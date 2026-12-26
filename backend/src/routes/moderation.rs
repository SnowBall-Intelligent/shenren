use super::{
    admin::{
        admin_quote_item, insert_person, AdminQuoteItem, AdminQuotesQuery, PaginatedAdminQuotes,
    },
    public::PersonBrief,
};
use crate::{
    entities::{
        persons,
        quotes::{
            self,
            status::{APPROVED, PENDING, REJECTED},
        },
    },
    error::{AppError, AppResult},
    logging::AuditContext,
    services::{
        auth::Admin,
        quote_place::{self, normalized_time, placement_rank, validate_anchor},
        sanitize::{normalize_quote_content, normalize_source},
        upload::{self, parse_avatar_url, qq_avatar_url, ApproveMultipart},
        write::{self, page_bounds},
    },
    state::AppState,
};
use axum::{
    extract::{Extension, Multipart, Path, Query, State},
    http::StatusCode,
    Json,
};
use chrono::{DateTime, FixedOffset, Utc};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, EntityTrait, PaginatorTrait,
    QueryFilter, QueryOrder, Set, TransactionTrait,
};
use serde::Deserialize;
use std::collections::HashMap;

fn brief(person: persons::Model) -> PersonBrief {
    PersonBrief {
        id: person.id,
        name: person.name,
        avatar_url: AppState::avatar_url(&person.avatar_path),
    }
}
async fn person<C: ConnectionTrait>(db: &C, id: i64) -> AppResult<persons::Model> {
    persons::Entity::find_by_id(id)
        .one(db)
        .await?
        .ok_or_else(|| AppError::bad_request("人物不存在"))
}
async fn lookup<C: ConnectionTrait>(db: &C, id: &str) -> AppResult<quotes::Model> {
    quotes::Entity::find_by_id(id.to_owned())
        .one(db)
        .await?
        .ok_or_else(|| AppError::not_found("语录不存在"))
}

#[derive(Deserialize)]
pub struct QuoteBody {
    person_id: i64,
    content: String,
    source: Option<String>,
    pinned: Option<bool>,
    published_at: Option<DateTime<FixedOffset>>,
    place_before_id: Option<String>,
    place_after_id: Option<String>,
    #[serde(default)]
    clear_position: bool,
    revision: Option<i64>,
}

pub async fn create_quote(
    State(state): State<AppState>,
    Admin(admin): Admin,
    Extension(audit): Extension<AuditContext>,
    Json(body): Json<QuoteBody>,
) -> AppResult<(StatusCode, Json<AdminQuoteItem>)> {
    let content = normalize_quote_content(&body.content)?;
    let source = normalize_source(body.source)?;
    let now = Utc::now().fixed_offset();
    let at = normalized_time(body.published_at.unwrap_or(now))?;
    let pinned = body.pinned.unwrap_or(false);
    let tx = write::begin(&state.db, body.revision).await?;
    let person = person(&tx, body.person_id).await?;
    let id = quote_place::new_quote_id();
    let rank = placement_rank(
        &tx,
        &id,
        pinned,
        at,
        body.place_before_id.as_deref(),
        body.place_after_id.as_deref(),
    )
    .await?;
    let inserted = quotes::ActiveModel {
        id: Set(id),
        person_id: Set(Some(person.id)),
        content: Set(content),
        source: Set(source),
        status: Set(APPROVED.to_owned()),
        pinned: Set(pinned),
        display_rank: Set(Some(rank)),
        published_at: Set(at),
        created_at: Set(now),
        reviewed_at: Set(Some(now)),
        reviewed_by: Set(Some(admin.id)),
        ..Default::default()
    }
    .insert(&tx)
    .await?;
    write::commit(tx).await?;
    audit.set_resource_id(&inserted.id);
    let msg = if at > now {
        "已安排定时发布"
    } else {
        "语录已添加"
    };
    Ok((
        StatusCode::CREATED,
        Json(admin_quote_item(inserted, Some(brief(person)), Some(msg))),
    ))
}

pub async fn update_quote(
    State(state): State<AppState>,
    _: Admin,
    Path(id): Path<String>,
    Json(body): Json<QuoteBody>,
) -> AppResult<Json<AdminQuoteItem>> {
    let content = normalize_quote_content(&body.content)?;
    let source = normalize_source(body.source)?;
    let tx = write::begin(&state.db, body.revision).await?;
    let old = lookup(&tx, &id).await?;
    let person = person(&tx, body.person_id).await?;
    let pinned = body.pinned.unwrap_or(old.pinned);
    let at = body
        .published_at
        .map(normalized_time)
        .transpose()?
        .unwrap_or(old.published_at);
    let manual = body.place_before_id.is_some() || body.place_after_id.is_some();
    if manual && body.clear_position {
        return Err(AppError::bad_request("排序选项冲突"));
    }
    let mut update: quotes::ActiveModel = old.clone().into();
    update.content = Set(content);
    update.source = Set(source);
    update.person_id = Set(Some(person.id));
    update.proposed_person_name = Set(None);
    update.proposed_person_avatar_url = Set(None);
    update.pinned = Set(pinned);
    update.published_at = Set(at);
    if old.status == APPROVED {
        if manual
            || body.clear_position
            || pinned != old.pinned
            || at != old.published_at
            || old.display_rank.is_none()
            || old.person_id.is_none()
        {
            update.display_rank = Set(Some(
                placement_rank(
                    &tx,
                    &id,
                    pinned,
                    at,
                    body.place_before_id.as_deref(),
                    body.place_after_id.as_deref(),
                )
                .await?,
            ));
        }
    } else if manual || body.clear_position {
        validate_anchor(
            &tx,
            &id,
            pinned,
            body.place_before_id.as_deref(),
            body.place_after_id.as_deref(),
            false,
        )
        .await?;
        update.place_before_id = Set(body.place_before_id);
        update.place_after_id = Set(body.place_after_id);
    }
    let updated = update.update(&tx).await?;
    write::commit(tx).await?;
    Ok(Json(admin_quote_item(
        updated,
        Some(brief(person)),
        Some("语录已更新"),
    )))
}

pub async fn delete_quote(
    State(state): State<AppState>,
    _: Admin,
    Path(id): Path<String>,
) -> AppResult<Json<serde_json::Value>> {
    let tx = write::begin(&state.db, None).await?;
    if quotes::Entity::delete_by_id(id)
        .exec(&tx)
        .await?
        .rows_affected
        == 0
    {
        return Err(AppError::not_found("语录不存在"));
    }
    write::commit(tx).await?;
    Ok(Json(serde_json::json!({"message":"语录已删除"})))
}

#[derive(Deserialize)]
pub struct OrderBody {
    ids: Vec<String>,
    revision: Option<i64>,
}
pub async fn reorder_quotes(
    State(state): State<AppState>,
    _: Admin,
    Json(body): Json<OrderBody>,
) -> AppResult<Json<serde_json::Value>> {
    let tx = write::begin(&state.db, body.revision).await?;
    quote_place::reorder_approved(&tx, &body.ids).await?;
    let revision = write::revision(&tx).await?;
    write::commit(tx).await?;
    Ok(Json(
        serde_json::json!({"message":"顺序已更新", "revision":revision}),
    ))
}

#[derive(Deserialize)]
pub struct MoveBody {
    direction: String,
    revision: Option<i64>,
}
pub async fn move_quote(
    State(state): State<AppState>,
    _: Admin,
    Path(id): Path<String>,
    Json(body): Json<MoveBody>,
) -> AppResult<Json<AdminQuoteItem>> {
    let up = match body.direction.as_str() {
        "up" => true,
        "down" => false,
        _ => return Err(AppError::bad_request("无效移动方向")),
    };
    let tx = write::begin(&state.db, body.revision).await?;
    let row = lookup(&tx, &id).await?;
    if row.status != APPROVED {
        return Err(AppError::bad_request("只能移动已通过的语录"));
    }
    quote_place::move_in_chain(&tx, &row, up).await?;
    let p = person(
        &tx,
        row.person_id
            .ok_or_else(|| AppError::bad_request("请先绑定人物"))?,
    )
    .await?;
    write::commit(tx).await?;
    Ok(Json(admin_quote_item(
        row,
        Some(brief(p)),
        Some("顺序已更新"),
    )))
}

pub async fn list_quotes_admin(
    State(state): State<AppState>,
    _: Admin,
    Query(query): Query<AdminQuotesQuery>,
) -> AppResult<Json<PaginatedAdminQuotes>> {
    let (page, page_size) = page_bounds(query.page, query.page_size, 200)?;
    let tx = state.db.begin().await?;
    let revision = write::revision(&tx).await?;
    let status = query.status.as_deref().map(str::trim).unwrap_or("");
    let now = Utc::now().fixed_offset();
    use quotes::Column as C;
    let all = quotes::Entity::find();
    let mut finder = match status {
        "" => all,
        "pending" | "rejected" => all.filter(C::Status.eq(status)).filter(
            Condition::any()
                .add(C::PersonId.is_not_null())
                .add(C::ProposedPersonName.is_not_null()),
        ),
        "unapproved" => all.filter(C::Status.is_in([PENDING, REJECTED])),
        "unbound" => all.filter(C::PersonId.is_null()).filter(
            Condition::any()
                .add(C::ProposedPersonName.is_null())
                .add(C::Status.eq(APPROVED)),
        ),
        "scheduled" => quote_place::approved().filter(C::PublishedAt.gt(now)),
        "approved" => quote_place::published(),
        _ => return Err(AppError::bad_request("未知语录状态")),
    };
    if let Some(pin) = query.pinned {
        finder = finder.filter(C::Pinned.eq(pin));
    }
    if let Some(search) = query.q.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
        finder = finder.filter(quote_place::quote_search_condition(search, true));
    }
    let ordered = if query.recent.unwrap_or(false) {
        finder.order_by_desc(C::PublishedAt).order_by_desc(C::Id)
    } else if status == APPROVED {
        quote_place::by_rank(finder)
    } else if status == "scheduled" {
        finder.order_by_asc(C::PublishedAt).order_by_asc(C::Id)
    } else {
        finder.order_by_desc(C::CreatedAt).order_by_desc(C::Id)
    };
    let pager = ordered.paginate(&tx, page_size);
    let total = pager.num_items().await?;
    let rows = pager.fetch_page(page - 1).await?;
    let ids: Vec<_> = rows.iter().filter_map(|q| q.person_id).collect();
    let people: HashMap<_, _> = persons::Entity::find()
        .filter(persons::Column::Id.is_in(ids))
        .all(&tx)
        .await?
        .into_iter()
        .map(|p| (p.id, brief(p)))
        .collect();
    let anchors: Vec<_> = rows
        .iter()
        .filter(|q| q.status != APPROVED)
        .filter_map(|q| {
            q.place_before_id
                .clone()
                .or_else(|| q.place_after_id.clone())
        })
        .collect();
    let mut previews = HashMap::new();
    if !anchors.is_empty() {
        for target in quote_place::approved()
            .filter(C::Id.is_in(anchors))
            .all(&tx)
            .await?
        {
            let preview = target.content.chars().take(80).collect::<String>();
            previews.insert(target.id, preview);
        }
    }
    let items = rows
        .into_iter()
        .map(|row| {
            let p = row.person_id.and_then(|id| people.get(&id)).cloned();
            let mut item = admin_quote_item(row, p, None);
            item.position_preview = item
                .place_before_id
                .as_ref()
                .or(item.place_after_id.as_ref())
                .and_then(|id| previews.get(id))
                .cloned();
            item
        })
        .collect();
    tx.commit().await?;
    Ok(Json(PaginatedAdminQuotes {
        items,
        total,
        page,
        page_size,
        revision,
    }))
}

#[derive(Deserialize, Default)]
pub struct Approval {
    revision: Option<i64>,
    person_id: Option<i64>,
    create_person_name: Option<String>,
    qq: Option<String>,
    avatar_url: Option<String>,
    published_at: Option<String>,
    place_before_id: Option<String>,
    place_after_id: Option<String>,
    #[serde(default)]
    reset_avatar: bool,
    #[serde(default)]
    clear_position: bool,
    #[serde(default)]
    qq_public_confirmed: bool,
}

pub async fn approve_quote(
    State(state): State<AppState>,
    Admin(admin): Admin,
    Path(id): Path<String>,
    form: Multipart,
) -> AppResult<Json<AdminQuoteItem>> {
    let input = upload::parse_approve_multipart(form).await?;
    approve(&state, admin.id, &id, input).await
}

pub async fn approve_quote_json(
    State(state): State<AppState>,
    Admin(admin): Admin,
    Path(id): Path<String>,
    body: Option<Json<Approval>>,
) -> AppResult<Json<AdminQuoteItem>> {
    let b = body.map(|b| b.0).unwrap_or_default();
    approve(
        &state,
        admin.id,
        &id,
        ApproveMultipart {
            revision: b.revision,
            person_id: b.person_id,
            create_person_name: b.create_person_name,
            avatar: None,
            qq_avatar_url: qq_avatar_url(b.qq.as_deref().unwrap_or(""))?,
            avatar_url: parse_avatar_url(b.avatar_url.as_deref().unwrap_or(""))?,
            reset_avatar: b.reset_avatar,
            place_before_id: b.place_before_id,
            place_after_id: b.place_after_id,
            published_at: b.published_at,
            clear_position: b.clear_position,
            qq_public_confirmed: b.qq_public_confirmed,
        },
    )
    .await
}

async fn approve(
    state: &AppState,
    admin_id: i64,
    id: &str,
    input: ApproveMultipart,
) -> AppResult<Json<AdminQuoteItem>> {
    let mut guard = None;
    let tx = write::begin(&state.db, input.revision).await?;
    let q = lookup(&tx, id).await?;
    if q.status != PENDING {
        return Err(AppError::conflict("该投稿已处理，请刷新"));
    }
    let at = quote_place::parse_published_at(input.published_at.as_deref(), q.published_at)?;
    let manual = input.place_before_id.is_some() || input.place_after_id.is_some();
    if manual && input.clear_position {
        return Err(AppError::bad_request("排序选项冲突"));
    }
    let (before, after) = if input.clear_position {
        (None, None)
    } else if manual {
        (
            input.place_before_id.as_deref(),
            input.place_after_id.as_deref(),
        )
    } else {
        (q.place_before_id.as_deref(), q.place_after_id.as_deref())
    };
    let rank = placement_rank(&tx, id, q.pinned, at, before, after).await?;
    let p = if let Some(pid) = input.person_id.or(q.person_id) {
        if input.create_person_name.is_some()
            || input.avatar.is_some()
            || input.qq_avatar_url.is_some()
            || input.avatar_url.is_some()
            || input.reset_avatar
        {
            return Err(AppError::bad_request(
                "绑定已有神人时不能同时创建人物或修改头像",
            ));
        }
        person(&tx, pid).await?
    } else {
        let name = input
            .create_person_name
            .filter(|n| !n.trim().is_empty())
            .or(q.proposed_person_name.clone())
            .ok_or_else(|| AppError::bad_request("请绑定人物或填写新人物名称"))?;
        let avatar_url = if input.avatar.is_none() && input.qq_avatar_url.is_none() {
            input.avatar_url.or_else(|| {
                if input.reset_avatar {
                    None
                } else {
                    q.proposed_person_avatar_url.clone()
                }
            })
        } else {
            None
        };
        if (input.qq_avatar_url.is_some() || upload::is_qq(avatar_url.as_deref()))
            && !input.qq_public_confirmed
        {
            return Err(AppError::bad_request("请确认 QQ 号将随头像链接公开"));
        }
        let name = crate::services::sanitize::normalize_person_name(&name)?;
        let avatar = upload::resolve_new_avatar(
            state.uploads_dir(),
            &name,
            input.avatar,
            input.qq_avatar_url,
            avatar_url,
        )
        .await?;
        let person = insert_person(&tx, name, &avatar).await?;
        guard = Some(avatar);
        person
    };
    let mut change: quotes::ActiveModel = q.into();
    change.status = Set(APPROVED.into());
    change.person_id = Set(Some(p.id));
    change.proposed_person_name = Set(None);
    change.proposed_person_avatar_url = Set(None);
    change.place_before_id = Set(None);
    change.place_after_id = Set(None);
    change.published_at = Set(at);
    change.display_rank = Set(Some(rank));
    change.reviewed_at = Set(Some(Utc::now().fixed_offset()));
    change.reviewed_by = Set(Some(admin_id));
    let row = change.update(&tx).await?;
    write::commit_with_files(tx, move || {
        if let Some(avatar) = guard {
            avatar.persist();
        }
    })
    .await?;
    Ok(Json(admin_quote_item(
        row,
        Some(brief(p)),
        Some("审核已通过"),
    )))
}

pub async fn reject_quote(
    State(state): State<AppState>,
    Admin(admin): Admin,
    Path(id): Path<String>,
) -> AppResult<Json<AdminQuoteItem>> {
    transition(&state, admin.id, &id, false).await
}
pub async fn resubmit(
    State(state): State<AppState>,
    Admin(admin): Admin,
    Path(id): Path<String>,
) -> AppResult<Json<AdminQuoteItem>> {
    transition(&state, admin.id, &id, true).await
}
async fn transition(
    state: &AppState,
    admin_id: i64,
    id: &str,
    reopen: bool,
) -> AppResult<Json<AdminQuoteItem>> {
    let tx = write::lock(&state.db).await?;
    let row = lookup(&tx, id).await?;
    let (expected, status) = if reopen {
        (REJECTED, PENDING)
    } else {
        (PENDING, REJECTED)
    };
    if row.status != expected {
        return Err(AppError::conflict("投稿状态已变更，请刷新"));
    }
    let p = if let Some(pid) = row.person_id {
        Some(brief(person(&tx, pid).await?))
    } else {
        None
    };
    let mut am: quotes::ActiveModel = row.into();
    am.status = Set(status.to_owned());
    am.reviewed_by = Set((!reopen).then_some(admin_id));
    am.reviewed_at = Set((!reopen).then(|| Utc::now().fixed_offset()));
    let updated = am.update(&tx).await?;
    write::commit(tx).await?;
    Ok(Json(admin_quote_item(
        updated,
        p,
        Some(if reopen {
            "已重新送审"
        } else {
            "已驳回"
        }),
    )))
}
