use std::collections::HashMap;
use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::Json;
use chrono::Utc;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, PaginatorTrait, QueryFilter,
    QueryOrder, QuerySelect, Set, TransactionTrait,
};
use serde::{Deserialize, Serialize};

use crate::entities::{persons, quotes, site_settings};
use crate::error::{AppError, AppResult};
use crate::routes::cached_json;
use crate::services::captcha::{CaptchaPayload, PublicProvider};
use crate::services::quote_place::{self, new_quote_id, parse_published_at};
use crate::services::sanitize::{normalize_proposed_name, normalize_source};
use crate::services::upload::qq_avatar_url;
use crate::services::write::{self, page_bounds};
use crate::state::AppState;

pub use crate::services::sanitize::normalize_quote_content;

#[derive(Serialize)]
pub struct PublicCaptcha {
    pub providers: Vec<PublicProvider>,
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_key: Option<String>,
}

#[derive(Serialize)]
pub struct SiteResponse {
    pub site_name: String,
    pub description: Option<String>,
    pub logo_url: Option<String>,
    pub footer: Option<String>,
    pub allow_propose_person: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub captcha: Option<PublicCaptcha>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

pub fn public_captcha(settings: &site_settings::Model) -> PublicCaptcha {
    let providers = crate::services::captcha::public_provider_list(settings);
    let (provider, site_key) = match providers.first() {
        Some(item) => (item.provider.clone(), Some(item.site_key.clone())),
        None => ("none".to_string(), None),
    };
    PublicCaptcha {
        providers,
        provider,
        site_key,
    }
}

#[derive(Serialize, Clone)]
pub struct PersonBrief {
    pub id: i64,
    pub name: String,
    pub avatar_url: String,
}

#[derive(Serialize)]
pub struct QuoteItem {
    pub id: String,
    pub person_id: i64,
    pub content: String,
    pub source: Option<String>,
    pub pinned: bool,
    pub published_at: chrono::DateTime<chrono::FixedOffset>,
    pub created_at: chrono::DateTime<chrono::FixedOffset>,
    pub person: PersonBrief,
}

#[derive(Serialize)]
pub struct PaginatedQuotes {
    pub items: Vec<QuoteItem>,
    pub page: u64,
    pub page_size: u64,
    pub total: u64,
    pub version: String,
}

#[derive(Deserialize)]
pub struct QuotesQuery {
    pub page: Option<u64>,
    pub page_size: Option<u64>,
    pub person_id: Option<i64>,
    pub q: Option<String>,
    pub pinned: Option<bool>,
    pub recent: Option<bool>,
}

#[derive(Deserialize)]
pub struct PersonsQuery {
    pub page: Option<u64>,
    pub q: Option<String>,
    pub limit: Option<u64>,
}

#[derive(Deserialize)]
pub struct SubmissionBody {
    pub person_id: Option<i64>,
    pub proposed_person_name: Option<String>,
    pub proposed_person_qq: Option<String>,
    #[serde(default)]
    pub qq_public_confirmed: bool,
    pub content: String,
    pub source: Option<String>,
    pub published_at: Option<String>,
    pub place_before_id: Option<String>,
    pub place_after_id: Option<String>,
    pub captcha: Option<CaptchaPayload>,
}

pub async fn get_site(State(state): State<AppState>, headers: HeaderMap) -> AppResult<Response> {
    let settings = ensure_site_settings(&state).await?;
    let captcha = public_captcha(&settings);
    let body = SiteResponse {
        site_name: settings.site_name,
        description: settings.description,
        logo_url: settings.logo_url,
        footer: settings.footer,
        allow_propose_person: settings.allow_propose_person,
        captcha: Some(captcha),
        message: None,
    };
    let raw = serde_json::to_vec(&body).map_err(|e| AppError::internal(format!("json: {e}")))?;
    let cached = crate::cache::cached_or_raw(raw);
    Ok(cached_json(&headers, &cached))
}

pub async fn list_persons(
    State(state): State<AppState>,
    Query(query): Query<PersonsQuery>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let q = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();
    let limit = query.limit.unwrap_or(50);
    let (page, limit) = page_bounds(query.page, Some(limit), 100)?;

    let mut finder = persons::Entity::find().order_by_asc(persons::Column::Name);
    if !q.is_empty() {
        finder = finder.filter(quote_place::search_text(persons::Column::Name, &q));
    }
    let rows = finder
        .order_by_asc(persons::Column::Id)
        .limit(limit)
        .offset((page - 1) * limit)
        .all(&state.db)
        .await?;
    let items: Vec<PersonBrief> = rows
        .into_iter()
        .map(|p| PersonBrief {
            id: p.id,
            name: p.name,
            avatar_url: AppState::avatar_url(&p.avatar_path),
        })
        .collect();
    let raw = serde_json::to_vec(&items).map_err(|e| AppError::internal(format!("json: {e}")))?;
    let cached = crate::cache::cached_or_raw(raw);
    Ok(cached_json(&headers, &cached))
}

pub(super) async fn quote_items<C: ConnectionTrait>(
    db: &C,
    rows: &[quotes::Model],
) -> AppResult<Vec<QuoteItem>> {
    let ids: std::collections::HashSet<i64> =
        rows.iter().filter_map(|quote| quote.person_id).collect();
    let people = if ids.is_empty() {
        Vec::new()
    } else {
        persons::Entity::find()
            .filter(persons::Column::Id.is_in(ids))
            .all(db)
            .await?
    };
    let people: HashMap<i64, persons::Model> = people
        .into_iter()
        .map(|person| (person.id, person))
        .collect();
    rows.iter()
        .map(|quote| {
            let person_id = quote
                .person_id
                .ok_or_else(|| AppError::internal("approved quote missing person_id"))?;
            let person = people
                .get(&person_id)
                .ok_or_else(|| AppError::internal(format!("person {person_id} missing")))?;
            Ok(QuoteItem {
                id: quote.id.clone(),
                person_id,
                content: quote.content.clone(),
                source: quote.source.clone(),
                pinned: quote.pinned,
                published_at: quote.published_at,
                created_at: quote.created_at,
                person: PersonBrief {
                    id: person.id,
                    name: person.name.clone(),
                    avatar_url: AppState::avatar_url(&person.avatar_path),
                },
            })
        })
        .collect()
}

pub async fn list_quotes(
    State(state): State<AppState>,
    Query(query): Query<QuotesQuery>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let (page, page_size) = page_bounds(query.page, query.page_size, 200)?;
    let tx = state.db.begin().await?;
    let revision = write::revision(&tx).await?;
    let mut finder = quote_place::published();
    if let Some(pid) = query.person_id {
        finder = finder.filter(quotes::Column::PersonId.eq(pid));
    }
    if let Some(pin) = query.pinned {
        finder = finder.filter(quotes::Column::Pinned.eq(pin));
    }
    if let Some(s) = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        finder = finder.filter(quote_place::quote_search_condition(s, false));
    }
    let ordered = if query.recent.unwrap_or(false) {
        finder
            .order_by_desc(quotes::Column::PublishedAt)
            .order_by_desc(quotes::Column::Id)
    } else {
        quote_place::by_rank(finder)
    };
    let pager = ordered.paginate(&tx, page_size);
    let total = pager.num_items().await?;
    let page_rows = pager.fetch_page(page - 1).await?;

    let items = quote_items(&tx, &page_rows).await?;
    tx.commit().await?;
    let payload = PaginatedQuotes {
        items,
        page,
        page_size,
        total,
        version: format!("{revision}-{total}"),
    };
    let raw =
        serde_json::to_vec(&payload).map_err(|_| AppError::internal("quotes serialization"))?;
    Ok(cached_json(&headers, &crate::cache::cached_or_raw(raw)))
}

pub async fn create_submission(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<SubmissionBody>,
) -> AppResult<(StatusCode, Json<serde_json::Value>)> {
    let content = normalize_quote_content(&body.content)?;
    let source = normalize_source(body.source)?;

    let settings = ensure_site_settings(&state).await?;
    let ip = state.config.client_ip(&headers, addr);

    let proposed_avatar_url = match body.proposed_person_qq.as_deref() {
        Some(raw) => qq_avatar_url(raw)?,
        None => None,
    };
    if proposed_avatar_url.is_some() && !body.qq_public_confirmed {
        return Err(AppError::bad_request("请确认 QQ 号将随头像链接公开"));
    }
    let (person_id, proposed_person_name, proposed_person_avatar_url) = match (
        body.person_id,
        body.proposed_person_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        proposed_avatar_url,
    ) {
        (Some(pid), None, None) => {
            let exists = persons::Entity::find_by_id(pid).one(&state.db).await?;
            if exists.is_none() {
                return Err(AppError::bad_request("神人不存在"));
            }
            (Some(pid), None, None)
        }
        (None, Some(name), avatar_url) => {
            if !settings.allow_propose_person {
                return Err(AppError::bad_request("当前未开放新神人投稿"));
            }
            (None, Some(normalize_proposed_name(&name)?), avatar_url)
        }
        (Some(_), Some(_), _) => {
            return Err(AppError::bad_request(
                "请选择已有神人或填写新神人名称，不能同时提交",
            ));
        }
        (Some(_), None, Some(_)) => {
            return Err(AppError::bad_request("选择已有神人时不能填写 QQ 号"));
        }
        (None, None, _) => {
            return Err(AppError::bad_request("请选择神人或填写新神人名称"));
        }
    };

    crate::services::captcha::verify_captcha(&settings, body.captcha.as_ref(), Some(ip)).await?;

    let tx = write::lock(&state.db).await?;
    let current = site_settings::Entity::find_by_id(settings.id)
        .one(&tx)
        .await?
        .ok_or_else(|| AppError::internal("missing settings"))?;
    if current.captcha_providers != settings.captcha_providers
        || (person_id.is_none() && !current.allow_propose_person)
    {
        return Err(AppError::conflict("投稿规则已更新，请刷新后重试"));
    }
    if let Some(pid) = person_id {
        if persons::Entity::find_by_id(pid).one(&tx).await?.is_none() {
            return Err(AppError::conflict("人物已删除，请重新选择"));
        }
    }
    quote_place::validate_anchor(
        &tx,
        "",
        false,
        body.place_before_id.as_deref(),
        body.place_after_id.as_deref(),
        true,
    )
    .await?;
    let now = Utc::now().fixed_offset();
    let published_at = parse_published_at(body.published_at.as_deref(), now)?;
    let quote_id = new_quote_id();
    let model = quotes::ActiveModel {
        id: Set(quote_id.clone()),
        person_id: Set(person_id),
        proposed_person_name: Set(proposed_person_name),
        proposed_person_avatar_url: Set(proposed_person_avatar_url),
        content: Set(content),
        source: Set(source),
        status: Set(quotes::status::PENDING.to_string()),
        created_at: Set(now),
        pinned: Set(false),
        published_at: Set(published_at),
        place_before_id: Set(body.place_before_id),
        place_after_id: Set(body.place_after_id),
        reviewed_at: Set(None),
        reviewed_by: Set(None),
        ..Default::default()
    };
    let inserted = model.insert(&tx).await?;
    write::commit(tx).await?;

    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({
            "id": inserted.id,
            "status": "pending",
            "message": "投稿成功，请等待审核"
        })),
    ))
}

pub async fn ensure_site_settings(state: &AppState) -> AppResult<site_settings::Model> {
    site_settings::Entity::find()
        .order_by_asc(site_settings::Column::Id)
        .one(&state.db)
        .await?
        .ok_or_else(|| AppError::internal("missing site settings"))
}
