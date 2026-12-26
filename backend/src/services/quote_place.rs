use crate::entities::{persons, quotes};
use crate::error::{AppError, AppResult};
use chrono::{DateTime, Datelike, FixedOffset, Timelike, Utc};
use sea_orm::{
    sea_query::{Expr, SimpleExpr},
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect,
    Select,
};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const GAP: i64 = 1_i64 << 32;

pub fn new_quote_id() -> String {
    Uuid::new_v4().to_string()
}

pub fn normalized_time(at: DateTime<FixedOffset>) -> AppResult<DateTime<FixedOffset>> {
    let utc = at.to_utc().fixed_offset();
    if !(1000..=9999).contains(&utc.year()) || utc.nanosecond() >= 1_000_000_000 {
        return Err(AppError::bad_request("发布时间必须在 1000 至 9999 年之间"));
    }
    Ok(utc
        .with_nanosecond(utc.timestamp_subsec_micros() * 1000)
        .unwrap())
}

pub fn parse_published_at(
    raw: Option<&str>,
    now: DateTime<FixedOffset>,
) -> AppResult<DateTime<FixedOffset>> {
    let at = match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            DateTime::parse_from_rfc3339(raw).map_err(|_| AppError::bad_request("发布时间无效"))?
        }
        None => now,
    };
    normalized_time(at)
}

pub fn search_text<C: ColumnTrait>(column: C, q: &str) -> SimpleExpr {
    let literal = q
        .trim()
        .replace('!', "!!")
        .replace('%', "!%")
        .replace('_', "!_");
    Expr::col((column.entity_name(), column))
        .like(sea_orm::sea_query::LikeExpr::new(format!("%{literal}%")).escape('!'))
}

pub fn quote_search_condition(q: &str, include_proposal: bool) -> Condition {
    let people = persons::Entity::find()
        .select_only()
        .column(persons::Column::Id)
        .filter(search_text(persons::Column::Name, q));
    use sea_orm::QueryTrait;
    let mut cond = Condition::any()
        .add(search_text(quotes::Column::Content, q))
        .add(quotes::Column::PersonId.in_subquery(people.into_query()));
    if include_proposal {
        cond = cond.add(search_text(quotes::Column::ProposedPersonName, q));
    }
    cond
}

pub fn approved() -> Select<quotes::Entity> {
    quotes::Entity::find()
        .filter(quotes::Column::Status.eq(quotes::status::APPROVED))
        .filter(quotes::Column::PersonId.is_not_null())
}

pub fn published() -> Select<quotes::Entity> {
    approved().filter(quotes::Column::PublishedAt.lte(Utc::now().fixed_offset()))
}

pub fn by_rank(query: Select<quotes::Entity>) -> Select<quotes::Entity> {
    query
        .order_by_desc(quotes::Column::Pinned)
        .order_by_asc(quotes::Column::DisplayRank)
        .order_by_asc(quotes::Column::Id)
}

fn bucket(pinned: bool, id: &str) -> Select<quotes::Entity> {
    approved()
        .filter(quotes::Column::Pinned.eq(pinned))
        .filter(quotes::Column::Id.ne(id))
}

pub async fn validate_anchor<C: ConnectionTrait>(
    db: &C,
    id: &str,
    pinned: bool,
    before: Option<&str>,
    after: Option<&str>,
    public: bool,
) -> AppResult<Option<i64>> {
    if before.is_some() && after.is_some() {
        return Err(AppError::bad_request("只能指定排在某条前面或后面其中之一"));
    }
    let Some(anchor) = before.or(after) else {
        return Ok(None);
    };
    if id == anchor {
        return Err(AppError::bad_request("不能相对自己排序"));
    }
    let mut query = bucket(pinned, id).filter(quotes::Column::Id.eq(anchor));
    if public {
        query = query.filter(quotes::Column::PublishedAt.lte(Utc::now().fixed_offset()));
    }
    query
        .one(db)
        .await?
        .and_then(|q| q.display_rank)
        .map(Some)
        .ok_or_else(|| AppError::bad_request("参考言论不可用或置顶状态不一致，请重新选择位置"))
}

async fn set_rank<C: ConnectionTrait>(db: &C, id: &str, rank: i64) -> AppResult<()> {
    quotes::Entity::update_many()
        .filter(quotes::Column::Id.eq(id))
        .col_expr(quotes::Column::DisplayRank, Expr::value(rank))
        .exec(db)
        .await?;
    Ok(())
}

fn between(left: Option<i64>, right: Option<i64>) -> Option<i64> {
    match (left, right) {
        (None, None) => Some(0),
        (Some(l), None) => l.checked_add(GAP),
        (None, Some(r)) => r.checked_sub(GAP),
        (Some(l), Some(r)) if i128::from(r) - i128::from(l) > 1 => Some(l.midpoint(r)),
        _ => None,
    }
}

// Caller holds the revision row until commit. Adjacent ranks normally leave
// enough space for a single-row insert. Re-space only when a gap is exhausted.
pub async fn placement_rank<C: ConnectionTrait>(
    db: &C,
    id: &str,
    pinned: bool,
    at: DateTime<FixedOffset>,
    before: Option<&str>,
    after: Option<&str>,
) -> AppResult<i64> {
    for _ in 0..2 {
        let mut boundary = validate_anchor(db, id, pinned, before, after, false).await?;
        if boundary.is_none() {
            boundary = bucket(pinned, id)
                .filter(quotes::Column::PublishedAt.gt(at))
                .order_by_asc(quotes::Column::PublishedAt)
                .order_by_desc(quotes::Column::DisplayRank)
                .one(db)
                .await?
                .and_then(|q| q.display_rank);
        }
        let (left, right) = match (before, boundary) {
            (Some(_), Some(r)) => {
                let l = bucket(pinned, id)
                    .filter(quotes::Column::DisplayRank.lt(r))
                    .order_by_desc(quotes::Column::DisplayRank)
                    .one(db)
                    .await?
                    .and_then(|q| q.display_rank);
                (l, Some(r))
            }
            (_, l) => {
                let mut q = bucket(pinned, id);
                if let Some(l) = l {
                    q = q.filter(quotes::Column::DisplayRank.gt(l));
                }
                (
                    l,
                    q.order_by_asc(quotes::Column::DisplayRank)
                        .one(db)
                        .await?
                        .and_then(|q| q.display_rank),
                )
            }
        };
        if let Some(value) = between(left, right) {
            return Ok(value);
        }
        let ids = bucket(pinned, id)
            .select_only()
            .column(quotes::Column::Id)
            .order_by_asc(quotes::Column::DisplayRank)
            .into_tuple::<String>()
            .all(db)
            .await?;
        tracing::info!(pinned, count = ids.len(), "re-spacing quote ranks");
        for (index, key) in ids.iter().enumerate() {
            set_rank(db, key, (index as i64 - ids.len() as i64 / 2) * GAP).await?;
        }
    }
    Err(AppError::conflict("排序已变化，请刷新后重试"))
}

pub async fn reorder_approved<C: ConnectionTrait>(db: &C, ids: &[String]) -> AppResult<()> {
    if ids.is_empty() || ids.len() > 200 || ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(AppError::bad_request("请提供 1 到 200 条不重复的语录"));
    }
    let rows = by_rank(approved().filter(quotes::Column::Id.is_in(ids.iter().cloned())))
        .select_only()
        .columns([
            quotes::Column::Id,
            quotes::Column::Pinned,
            quotes::Column::DisplayRank,
        ])
        .into_tuple::<(String, bool, i64)>()
        .all(db)
        .await?;
    if rows.len() != ids.len() {
        return Err(AppError::bad_request("只能重排已绑定人物且已通过的语录"));
    }
    let pins: HashMap<_, _> = rows.iter().map(|(id, pin, _)| (id, *pin)).collect();
    for ((old, pin, rank), id) in rows.iter().zip(ids) {
        if pins.get(id) != Some(pin) {
            return Err(AppError::bad_request(
                "不能跨置顶分组拖拽，请通过编辑修改置顶状态",
            ));
        }
        if old != id {
            set_rank(db, id, *rank).await?;
        }
    }
    Ok(())
}

pub async fn move_in_chain<C: ConnectionTrait>(
    db: &C,
    quote: &quotes::Model,
    up: bool,
) -> AppResult<()> {
    let rank = quote
        .display_rank
        .filter(|_| quote.person_id.is_some())
        .ok_or_else(|| AppError::bad_request("该语录无法移动"))?;
    let mut q = bucket(quote.pinned, &quote.id);
    let now = Utc::now().fixed_offset();
    q = if quote.published_at > now {
        q.filter(quotes::Column::PublishedAt.gt(now))
    } else {
        q.filter(quotes::Column::PublishedAt.lte(now))
    };
    let c = quotes::Column::DisplayRank;
    let peer = if up {
        q.filter(c.lt(rank)).order_by_desc(c)
    } else {
        q.filter(c.gt(rank)).order_by_asc(c)
    }
    .one(db)
    .await?
    .ok_or_else(|| {
        AppError::bad_request(if up {
            "已经在最前"
        } else {
            "已经在最后"
        })
    })?;
    set_rank(
        db,
        &quote.id,
        peer.display_rank
            .ok_or_else(|| AppError::conflict("顺序需要刷新"))?,
    )
    .await?;
    set_rank(db, &peer.id, rank).await
}
