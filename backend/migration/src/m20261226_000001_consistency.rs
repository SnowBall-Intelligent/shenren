use chrono::{DateTime, FixedOffset};
use sea_orm_migration::prelude::*;
use sea_orm_migration::sea_orm::{
    ConnectionTrait, DatabaseBackend, FromQueryResult, Statement, TransactionTrait,
};
use std::collections::{HashMap, HashSet};

#[derive(DeriveMigrationName)]
pub struct Migration;

#[derive(FromQueryResult)]
struct Entry {
    id: String,
    published_at: DateTime<FixedOffset>,
    place_after_id: Option<String>,
    place_before_id: Option<String>,
}

// Walk each surviving run. A missing/repeated link must never overwrite
// another run. Preserve the old pointers as evidence for manual recovery.
fn legacy_order(entries: &[Entry]) -> Vec<&Entry> {
    let map: HashMap<_, _> = entries.iter().map(|e| (e.id.as_str(), e)).collect();
    let mut seen = HashSet::new();
    let mut result = Vec::with_capacity(entries.len());
    let heads = entries.iter().filter(|e| {
        e.place_after_id
            .as_deref()
            .and_then(|id| map.get(id))
            .and_then(|prev| prev.place_before_id.as_deref())
            != Some(e.id.as_str())
    });
    let mut runs = 0;
    for first in heads.chain(entries.iter()) {
        if seen.contains(first.id.as_str()) {
            continue;
        }
        runs += 1;
        let mut next = Some(first);
        while let Some(item) = next {
            if !seen.insert(item.id.as_str()) {
                break;
            }
            result.push(item);
            next = item
                .place_before_id
                .as_deref()
                .and_then(|id| map.get(id))
                .copied();
        }
    }
    if runs > 1 || entries.iter().all(|e| e.place_after_id.is_some()) && !entries.is_empty() {
        eprintln!("Legacy quote links were discontinuous; retained original links and ordered surviving runs");
    }
    result
}

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, m: &SchemaManager) -> Result<(), DbErr> {
        let db = m.get_connection();
        let backend = m.get_database_backend();
        for (table, column, ddl) in [
            (
                "quotes",
                "display_rank",
                "ALTER TABLE quotes ADD COLUMN display_rank BIGINT NULL",
            ),
            (
                "site_settings",
                "revision",
                "ALTER TABLE site_settings ADD COLUMN revision BIGINT NOT NULL DEFAULT 0",
            ),
            (
                "admins",
                "session_version",
                "ALTER TABLE admins ADD COLUMN session_version BIGINT NOT NULL DEFAULT 0",
            ),
        ] {
            if !m.has_column(table, column).await? {
                db.execute_unprepared(ddl).await?;
            }
        }
        if backend == DatabaseBackend::MySql {
            db.execute_unprepared("ALTER TABLE quotes MODIFY published_at DATETIME(6) NOT NULL, MODIFY created_at DATETIME(6) NOT NULL, MODIFY reviewed_at DATETIME(6) NULL").await?;
        }
        let tx = db.begin().await?;
        // Some historic SQLite deployments wrote while foreign key enforcement
        // was disabled. Match ON DELETE SET NULL without losing review state.
        tx.execute_unprepared("UPDATE quotes SET person_id=NULL WHERE person_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM persons WHERE persons.id=quotes.person_id)").await?;
        tx.execute_unprepared("UPDATE quotes SET reviewed_by=NULL WHERE reviewed_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM admins WHERE admins.id=quotes.reviewed_by)").await?;
        if backend == DatabaseBackend::Sqlite {
            let rows = Entry::find_by_statement(Statement::from_string(
                backend,
                "SELECT id, published_at, place_before_id, place_after_id FROM quotes",
            ))
            .all(&tx)
            .await?;
            for row in rows {
                let at = row.published_at.to_utc().fixed_offset();
                tx.execute(Statement::from_sql_and_values(
                    backend,
                    "UPDATE quotes SET published_at=? WHERE id=?",
                    [at.into(), row.id.into()],
                ))
                .await?;
            }
        }
        for pinned in [false, true] {
            let rows=Entry::find_by_statement(Statement::from_sql_and_values(backend,
                "SELECT id, published_at, place_after_id, place_before_id FROM quotes WHERE status='approved' AND pinned=? ORDER BY published_at DESC, id DESC",[pinned.into()])).all(&tx).await?;
            for (n, row) in legacy_order(&rows).into_iter().enumerate() {
                let rank = (n as i64) * (1_i64 << 32);
                tx.execute(Statement::from_sql_and_values(
                    backend,
                    "UPDATE quotes SET display_rank=? WHERE id=?",
                    [rank.into(), row.id.clone().into()],
                ))
                .await?;
            }
        }
        // An explicitly addressed row prevents two first requests from creating two defaults.
        if tx
            .query_one(Statement::from_string(
                backend,
                "SELECT id FROM site_settings LIMIT 1",
            ))
            .await?
            .is_none()
        {
            tx.execute_unprepared("INSERT INTO site_settings (id,site_name,description,allow_propose_person,captcha_provider,captcha_providers,captcha_admin_account_enabled,revision) VALUES (1,'神人网','收录逆天言论',0,'none','[]',0,0)").await?;
        }
        tx.commit().await?;
        for (name, columns) in [
            ("idx_quotes_rank", "status, pinned DESC, display_rank, id"),
            (
                "idx_quotes_insert",
                "status, pinned, published_at, display_rank DESC",
            ),
            ("idx_quotes_due", "status, published_at, id"),
            (
                "idx_quotes_person_rank",
                "person_id, status, pinned DESC, display_rank, id",
            ),
            ("idx_quotes_status_created_at", "status, created_at"),
            (
                "idx_quotes_status_person_created_at",
                "status, person_id, created_at",
            ),
            ("idx_quotes_status_pinned", "status, pinned"),
        ] {
            if !m.has_index("quotes", name).await? {
                db.execute_unprepared(&format!("CREATE INDEX {name} ON quotes ({columns})"))
                    .await?;
            }
        }
        Ok(())
    }
    async fn down(&self, _: &SchemaManager) -> Result<(), DbErr> {
        Err(DbErr::Custom(
            "The previous linked-list format cannot represent later rank edits. Restore a backup."
                .into(),
        ))
    }
}
