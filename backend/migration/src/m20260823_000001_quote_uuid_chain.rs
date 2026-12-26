use sea_orm::{ConnectionTrait, DatabaseBackend, FromQueryResult, Statement};
use sea_orm_migration::prelude::*;
use uuid::Uuid;

#[derive(FromQueryResult)]
struct OldQuoteRow {
    id: i64,
    person_id: Option<i64>,
    proposed_person_name: Option<String>,
    content: String,
    source: Option<String>,
    status: String,
    pinned: bool,
    sort_order: i32,
    published_at: chrono::DateTime<chrono::FixedOffset>,
    place_before_id: Option<i64>,
    place_after_id: Option<i64>,
    created_at: chrono::DateTime<chrono::FixedOffset>,
    reviewed_at: Option<chrono::DateTime<chrono::FixedOffset>>,
    reviewed_by: Option<i64>,
}

// Old SQLite releases could commit the first rename and then fail. The
// numeric table is the source of truth until the complete swap commits.
pub(crate) async fn recover_interrupted(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    if manager.has_table("quotes").await? || !manager.has_table("quotes_legacy").await? {
        return Ok(());
    }
    if !manager.has_column("quotes_legacy", "sort_order").await?
        || !manager.has_table("seaql_migrations").await?
        || manager.has_table("quotes_interrupted_backup").await?
    {
        return Err(DbErr::Custom(
            "ambiguous interrupted quotes migration; preserve tables for recovery".into(),
        ));
    }
    let db = manager.get_connection();
    let newer = db.query_one(Statement::from_string(DatabaseBackend::Sqlite,
        "SELECT version FROM seaql_migrations WHERE version > 'm20260823_000001_quote_uuid_chain' LIMIT 1")).await?;
    if newer.is_some() {
        return Err(DbErr::Custom(
            "missing active quotes table after newer migrations".into(),
        ));
    }
    if manager.has_table("quotes_new").await? {
        if !manager.has_column("quotes_new", "place_after_id").await?
            || manager.has_column("quotes_new", "sort_order").await?
        {
            return Err(DbErr::Custom("unexpected quotes_new schema".into()));
        }
        db.execute_unprepared("ALTER TABLE quotes_new RENAME TO quotes_interrupted_backup")
            .await?;
    }
    db.execute_unprepared("ALTER TABLE quotes_legacy RENAME TO quotes")
        .await?;
    db.execute_unprepared(
        "DELETE FROM seaql_migrations WHERE version = 'm20260823_000001_quote_uuid_chain'",
    )
    .await?;
    eprintln!("Recovered interrupted quote table swap from the intact legacy table");
    Ok(())
}

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_table("quotes").await? {
            return Err(DbErr::Custom("missing quotes table".into()));
        }
        if !manager.has_column("quotes", "sort_order").await? {
            if !manager.has_column("quotes", "place_after_id").await? {
                return Err(DbErr::Custom("unexpected quotes schema".into()));
            }
            return ensure_indexes(manager).await;
        }

        let db = manager.get_connection();
        let backend = manager.get_database_backend();

        let rows: Vec<OldQuoteRow> = OldQuoteRow::find_by_statement(Statement::from_string(
            backend,
            "SELECT id, person_id, proposed_person_name, content, source, status, pinned, \
             sort_order, published_at, place_before_id, place_after_id, created_at, \
             reviewed_at, reviewed_by FROM quotes"
                .to_string(),
        ))
        .all(db)
        .await?;

        let mut id_map: std::collections::HashMap<i64, String> = std::collections::HashMap::new();
        for row in &rows {
            id_map.insert(row.id, Uuid::new_v4().to_string());
        }

        let mut chain_after: std::collections::HashMap<String, Option<String>> =
            std::collections::HashMap::new();
        let mut chain_before: std::collections::HashMap<String, Option<String>> =
            std::collections::HashMap::new();

        for pinned in [false, true] {
            let mut bucket: Vec<&OldQuoteRow> = rows
                .iter()
                .filter(|r| r.status == "approved" && r.pinned == pinned)
                .collect();
            bucket.sort_by(|a, b| {
                b.sort_order
                    .cmp(&a.sort_order)
                    .then_with(|| b.published_at.cmp(&a.published_at))
                    .then_with(|| b.id.cmp(&a.id))
            });
            for (i, row) in bucket.iter().enumerate() {
                let uid = id_map[&row.id].clone();
                let after = if i == 0 {
                    None
                } else {
                    Some(id_map[&bucket[i - 1].id].clone())
                };
                let before = if i + 1 < bucket.len() {
                    Some(id_map[&bucket[i + 1].id].clone())
                } else {
                    None
                };
                chain_after.insert(uid.clone(), after);
                chain_before.insert(uid, before);
            }
        }

        let timestamp_sql = match backend {
            DatabaseBackend::Sqlite => "TEXT",
            DatabaseBackend::MySql => "TIMESTAMP",
            _ => {
                return Err(DbErr::Custom(
                    "quote uuid migration supports sqlite and mysql only".into(),
                ))
            }
        };
        let uuid_sql = match backend {
            DatabaseBackend::MySql => "VARCHAR(36)",
            DatabaseBackend::Sqlite => "TEXT",
            _ => unreachable!(),
        };

        if manager.has_table("quotes_legacy").await? {
            return Err(DbErr::Custom(
                "ambiguous legacy quote table; refusing to overwrite it".into(),
            ));
        }
        if manager.has_table("quotes_new").await? {
            if manager.has_table("quotes_interrupted_backup").await? {
                return Err(DbErr::Custom("multiple incomplete quote migrations".into()));
            }
            db.execute_unprepared("ALTER TABLE quotes_new RENAME TO quotes_interrupted_backup")
                .await?;
        }

        db.execute_unprepared(&format!(
            "CREATE TABLE quotes_new (
                id {uuid_sql} PRIMARY KEY NOT NULL,
                person_id BIGINT NULL,
                proposed_person_name VARCHAR(128) NULL,
                content TEXT NOT NULL,
                source TEXT NULL,
                status VARCHAR(32) NOT NULL,
                pinned BOOLEAN NOT NULL DEFAULT 0,
                published_at {timestamp_sql} NOT NULL,
                place_before_id {uuid_sql} NULL,
                place_after_id {uuid_sql} NULL,
                created_at {timestamp_sql} NOT NULL,
                reviewed_at {timestamp_sql} NULL,
                reviewed_by BIGINT NULL,
                FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE SET NULL ON UPDATE CASCADE,
                FOREIGN KEY (reviewed_by) REFERENCES admins(id) ON DELETE SET NULL ON UPDATE CASCADE
            )",
        ))
        .await?;

        for row in &rows {
            let new_id = id_map[&row.id].clone();
            let (place_before, place_after) = if row.status == "approved" {
                (
                    chain_before.get(&new_id).cloned().flatten(),
                    chain_after.get(&new_id).cloned().flatten(),
                )
            } else {
                let intent_before = row
                    .place_before_id
                    .and_then(|old| id_map.get(&old).cloned());
                let intent_after = row.place_after_id.and_then(|old| id_map.get(&old).cloned());
                (intent_before, intent_after)
            };

            db.execute(Statement::from_sql_and_values(
                backend,
                "INSERT INTO quotes_new (
                    id, person_id, proposed_person_name, content, source, status, pinned,
                    published_at, place_before_id, place_after_id, created_at, reviewed_at,
                    reviewed_by
                ) VALUES (?, (SELECT id FROM persons WHERE id=?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM admins WHERE id=?))",
                vec![
                    new_id.into(),
                    row.person_id.into(),
                    row.proposed_person_name.clone().into(),
                    row.content.clone().into(),
                    row.source.clone().into(),
                    row.status.clone().into(),
                    row.pinned.into(),
                    row.published_at.into(),
                    place_before.into(),
                    place_after.into(),
                    row.created_at.into(),
                    row.reviewed_at.into(),
                    row.reviewed_by.into(),
                ],
            ))
            .await?;
        }

        let complete = db.query_one(Statement::from_sql_and_values(
            backend,
            "SELECT 1 WHERE (SELECT COUNT(*) FROM quotes_new)=? AND (SELECT COUNT(*) FROM quotes)=?",
            [ (rows.len() as i64).into(), (rows.len() as i64).into() ],
        )).await?;
        if complete.is_none() {
            return Err(DbErr::Custom(
                "quote count changed during migration; preserved both tables".into(),
            ));
        }

        match backend {
            DatabaseBackend::MySql => {
                db.execute_unprepared("RENAME TABLE quotes TO quotes_legacy, quotes_new TO quotes")
                    .await?;
            }
            DatabaseBackend::Sqlite => {
                db.execute_unprepared("ALTER TABLE quotes RENAME TO quotes_legacy")
                    .await?;
                // The outer SQLite transaction also records the migration version.
                db.execute_unprepared("ALTER TABLE quotes_new RENAME TO quotes")
                    .await?;
            }
            _ => unreachable!(),
        }
        db.execute_unprepared("DROP TABLE quotes_legacy").await?;

        ensure_indexes(manager).await
    }

    async fn down(&self, _manager: &SchemaManager) -> Result<(), DbErr> {
        Err(DbErr::Custom(
            "quote uuid chain migration cannot be reversed automatically".into(),
        ))
    }
}

async fn ensure_indexes(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    create_index_if_missing(
        manager,
        "idx_quotes_status_created_at",
        &[Quotes::Status, Quotes::CreatedAt],
    )
    .await?;
    create_index_if_missing(
        manager,
        "idx_quotes_status_person_created_at",
        &[Quotes::Status, Quotes::PersonId, Quotes::CreatedAt],
    )
    .await?;
    create_index_if_missing(
        manager,
        "idx_quotes_status_pinned",
        &[Quotes::Status, Quotes::Pinned],
    )
    .await?;
    Ok(())
}

async fn create_index_if_missing(
    manager: &SchemaManager<'_>,
    name: &str,
    columns: &[Quotes],
) -> Result<(), DbErr> {
    if manager.has_index("quotes", name).await? {
        return Ok(());
    }
    let mut index = Index::create();
    index.name(name).table(Quotes::Table);
    for column in columns {
        index.col(*column);
    }
    manager.create_index(index.to_owned()).await
}

#[derive(Copy, Clone, DeriveIden)]
enum Quotes {
    Table,
    Status,
    PersonId,
    Pinned,
    CreatedAt,
}
