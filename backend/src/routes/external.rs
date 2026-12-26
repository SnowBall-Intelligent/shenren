use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, FixedOffset, Utc};
use rand_core::{OsRng, RngCore};
use sea_orm::sea_query::{Condition, Expr};
use sea_orm::{
    ColumnTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect,
    TransactionTrait,
};
use serde::Deserialize;

use crate::entities::{api_keys, quotes};
use crate::error::{AppError, AppResult};
use crate::routes::public::{quote_items, PaginatedQuotes};
use crate::services::api_key::{
    api_key_hash_matches, api_key_prefix, ip_allowed, parse_string_list, source_domain_allowed,
    ApiKeyPermit, RateSnapshot,
};
use crate::services::quote_place;
use crate::services::write;
use crate::state::AppState;

const RATE_LIMIT_HEADER: HeaderName = HeaderName::from_static("x-ratelimit-limit");
const RATE_REMAINING_HEADER: HeaderName = HeaderName::from_static("x-ratelimit-remaining");
const RATE_RESET_HEADER: HeaderName = HeaderName::from_static("x-ratelimit-reset");
const QUOTA_LIMIT_HEADER: HeaderName = HeaderName::from_static("x-quota-limit");
const QUOTA_REMAINING_HEADER: HeaderName = HeaderName::from_static("x-quota-remaining");

#[derive(Deserialize)]
pub struct ExternalQuotesQuery {
    pub page: Option<u64>,
    pub page_size: Option<u64>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub person_id: Option<i64>,
}

#[derive(Deserialize)]
pub struct ExternalRandomQuery {
    pub from: Option<String>,
    pub to: Option<String>,
    pub person_id: Option<i64>,
}

struct AuthorizedKey {
    model: api_keys::Model,
    rate: RateSnapshot,
    _permit: ApiKeyPermit,
}

type TimeRange = (Option<DateTime<FixedOffset>>, Option<DateTime<FixedOffset>>);

fn parse_range(from: Option<&str>, to: Option<&str>) -> AppResult<TimeRange> {
    let parse = |raw: &str, field: &str| {
        DateTime::parse_from_rfc3339(raw.trim())
            .map_err(|_| AppError::bad_request(format!("{field} 必须是 RFC3339 时间")))
            .and_then(quote_place::normalized_time)
    };
    let from = from.map(|raw| parse(raw, "from")).transpose()?;
    let to = to.map(|raw| parse(raw, "to")).transpose()?;
    if from.zip(to).is_some_and(|(from, to)| from > to) {
        return Err(AppError::bad_request("from 不能晚于 to"));
    }
    Ok((from, to))
}

fn reject_person_filter(person_id: Option<i64>) -> AppResult<()> {
    if person_id.is_some() {
        return Err(AppError::bad_request(
            "person_id 参数已预留，当前 API 版本暂不支持",
        ));
    }
    Ok(())
}

async fn authorize(
    state: &AppState,
    headers: &HeaderMap,
    peer: SocketAddr,
) -> AppResult<AuthorizedKey> {
    let raw = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            let mut parts = value.split_whitespace();
            match (parts.next(), parts.next(), parts.next()) {
                (Some(scheme), Some(token), None) if scheme.eq_ignore_ascii_case("bearer") => {
                    Some(token)
                }
                _ => None,
            }
        })
        .ok_or_else(|| AppError::unauthorized("缺少有效的 Bearer API Key"))?;
    let prefix =
        api_key_prefix(raw).ok_or_else(|| AppError::unauthorized("缺少有效的 Bearer API Key"))?;
    let model = api_keys::Entity::find()
        .filter(api_keys::Column::KeyPrefix.eq(prefix))
        .one(&state.db)
        .await?
        .filter(|key| api_key_hash_matches(&key.key_hash, raw))
        .ok_or_else(|| AppError::unauthorized("API Key 无效"))?;
    if !model.enabled {
        return Err(AppError::forbidden("API Key 已停用"));
    }

    let ip_rules = parse_string_list(&model.allowed_ips)?;
    let client_ip = state.config.client_ip(headers, peer);
    if !ip_allowed(client_ip, &ip_rules) {
        return Err(AppError::forbidden("当前 IP 不在允许范围内"));
    }
    let domain_rules = parse_string_list(&model.allowed_domains)?;
    if !source_domain_allowed(headers, &domain_rules) {
        return Err(AppError::forbidden("当前来源域名不在允许范围内"));
    }

    let (permit, rate) = state
        .api_key_limiters
        .check_and_acquire(
            model.id,
            model.rate_limit.and_then(|value| value.try_into().ok()),
            model
                .rate_window_secs
                .and_then(|value| value.try_into().ok()),
            model
                .concurrency_limit
                .and_then(|value| value.try_into().ok()),
        )
        .map_err(|error| AppError::ApiLimit {
            message: error.message.to_string(),
            retry_after: error.retry_after,
        })?;

    Ok(AuthorizedKey {
        model,
        rate,
        _permit: permit,
    })
}

// Bill only when the response has been materialized. A conditional update
// serializes the last credit across processes, even on concurrent GETs.
async fn charge(state: &AppState, auth: &mut AuthorizedKey) -> AppResult<()> {
    let model = &auth.model;
    let tx = state.db.begin().await?;
    let quota_condition = Condition::any()
        .add(api_keys::Column::TotalQuota.is_null())
        .add(Expr::col(api_keys::Column::UsedCount).lt(Expr::col(api_keys::Column::TotalQuota)));
    let now = Utc::now().fixed_offset();
    let result = api_keys::Entity::update_many()
        .col_expr(
            api_keys::Column::UsedCount,
            Expr::col(api_keys::Column::UsedCount).add(1),
        )
        .col_expr(api_keys::Column::LastUsedAt, Expr::value(Some(now)))
        .filter(api_keys::Column::Id.eq(model.id))
        .filter(api_keys::Column::Enabled.eq(true))
        .filter(quota_condition)
        .exec(&tx)
        .await?;
    if result.rows_affected == 0 {
        return Err(AppError::ApiLimit {
            message: "该 API Key 总额度已用尽".to_string(),
            retry_after: None,
        });
    }
    let model = api_keys::Entity::find_by_id(model.id)
        .one(&tx)
        .await?
        .ok_or_else(|| AppError::unauthorized("API Key 无效"))?;
    write::commit(tx).await?;
    auth.model = model;
    Ok(())
}

fn apply_limit_headers(response: &mut Response, auth: &AuthorizedKey) {
    let headers = response.headers_mut();
    let insert_number = |headers: &mut HeaderMap, name: HeaderName, value: u64| {
        if let Ok(value) = HeaderValue::from_str(&value.to_string()) {
            headers.insert(name, value);
        }
    };
    if let Some(limit) = auth.rate.limit {
        insert_number(headers, RATE_LIMIT_HEADER, limit);
    }
    if let Some(remaining) = auth.rate.remaining {
        insert_number(headers, RATE_REMAINING_HEADER, remaining);
    }
    if let Some(reset) = auth.rate.reset_after {
        insert_number(headers, RATE_RESET_HEADER, reset);
    }
    if let Some(limit) = auth
        .model
        .total_quota
        .and_then(|value| value.try_into().ok())
    {
        insert_number(headers, QUOTA_LIMIT_HEADER, limit);
        let used = u64::try_from(auth.model.used_count).unwrap_or_default();
        insert_number(headers, QUOTA_REMAINING_HEADER, limit.saturating_sub(used));
    }
}

fn filtered_quotes(
    from: Option<DateTime<FixedOffset>>,
    to: Option<DateTime<FixedOffset>>,
) -> sea_orm::Select<quotes::Entity> {
    let mut q = quote_place::published();
    if let Some(from) = from {
        q = q.filter(quotes::Column::PublishedAt.gte(from.to_utc().fixed_offset()));
    }
    if let Some(to) = to {
        q = q.filter(quotes::Column::PublishedAt.lte(to.to_utc().fixed_offset()));
    }
    q
}

pub async fn list_quotes(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    method: Method,
    Query(query): Query<ExternalQuotesQuery>,
) -> AppResult<Response> {
    reject_person_filter(query.person_id)?;
    let (page, page_size) = write::page_bounds(query.page, query.page_size, 100)?;
    let (from, to) = parse_range(query.from.as_deref(), query.to.as_deref())?;
    let mut auth = authorize(&state, &headers, peer).await?;
    let tx = state.db.begin().await?;
    let revision = write::revision(&tx).await?;
    let pager = quote_place::by_rank(filtered_quotes(from, to)).paginate(&tx, page_size);
    let total = pager.num_items().await?;
    let rows = pager.fetch_page(page - 1).await?;
    let items = quote_items(&tx, &rows).await?;
    tx.commit().await?;
    let mut response = Json(PaginatedQuotes {
        items,
        page,
        page_size,
        total,
        version: format!("{revision}-{total}"),
    })
    .into_response();
    if method == Method::GET && !rows.is_empty() && response.status().is_success() {
        charge(&state, &mut auth).await?;
    }
    apply_limit_headers(&mut response, &auth);
    Ok(response)
}

pub async fn random_quote(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    method: Method,
    Query(query): Query<ExternalRandomQuery>,
) -> AppResult<Response> {
    reject_person_filter(query.person_id)?;
    let (from, to) = parse_range(query.from.as_deref(), query.to.as_deref())?;
    let mut auth = authorize(&state, &headers, peer).await?;
    let tx = state.db.begin().await?;
    let finder = filtered_quotes(from, to);
    let count = finder.clone().count(&tx).await?;
    if count == 0 {
        return Err(AppError::not_found("指定范围内没有语录"));
    }
    let rows = finder
        .order_by_asc(quotes::Column::Id)
        .offset(OsRng.next_u64() % count)
        .limit(1)
        .all(&tx)
        .await?;
    let item = quote_items(&tx, &rows)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::not_found("指定范围内没有语录"))?;
    tx.commit().await?;
    let mut response = Json(item).into_response();
    if method == Method::GET && response.status().is_success() {
        charge(&state, &mut auth).await?;
    }
    apply_limit_headers(&mut response, &auth);
    Ok(response)
}
