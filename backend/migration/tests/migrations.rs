use migration::{Migrator, MigratorTrait};
use sea_orm_migration::prelude::SchemaManager;
use sea_orm_migration::sea_orm::{
    ConnectionTrait, Database, DatabaseBackend, FromQueryResult, Statement,
};

const LEGACY_MIGRATION_COUNT: u32 = 6;
const FIRST_CONTENT: &str = "迁移测试：引号 ' 与反斜杠 \\ 必须原样保留";
const SECOND_CONTENT: &str = "迁移测试：接龙第二条";

#[derive(Debug, FromQueryResult)]
struct MigratedQuote {
    id: String,
    content: String,
    place_before_id: Option<String>,
    place_after_id: Option<String>,
}

#[derive(Debug, FromQueryResult)]
struct MigratedAdmin {
    username: String,
    role: String,
}

#[derive(Debug, FromQueryResult)]
struct MigratedSettings {
    captcha_admin_account_enabled: bool,
}

#[tokio::test]
async fn migrates_legacy_quotes_on_configured_database() {
    let database_url =
        std::env::var("TEST_DATABASE_URL").unwrap_or_else(|_| "sqlite::memory:".into());
    let db = Database::connect(&database_url)
        .await
        .expect("connect migration test database");
    let backend = db.get_database_backend();
    assert!(matches!(
        backend,
        DatabaseBackend::Sqlite | DatabaseBackend::MySql
    ));
    let probe = if backend == DatabaseBackend::MySql {
        "SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() LIMIT 1"
    } else {
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1"
    };
    assert!(
        db.query_one(Statement::from_string(backend, probe))
            .await
            .unwrap()
            .is_none(),
        "migration integration tests require an empty database"
    );
    let initial_schema = SchemaManager::new(&db);
    assert!(
        !initial_schema
            .has_table("seaql_migrations")
            .await
            .expect("inspect migration history table"),
        "migration integration tests require a dedicated empty database"
    );

    Migrator::up(&db, Some(LEGACY_MIGRATION_COUNT))
        .await
        .expect("apply legacy migrations");
    let schema = SchemaManager::new(&db);
    assert!(schema
        .has_column("quotes", "sort_order")
        .await
        .expect("inspect legacy quote schema"));

    let now = chrono::Utc::now().fixed_offset();
    db.execute(Statement::from_sql_and_values(
        backend,
        "INSERT INTO admins (username, password_hash, created_at) VALUES (?, ?, ?)",
        vec![
            "legacy-admin".into(),
            "legacy-password-hash".into(),
            now.into(),
        ],
    ))
    .await
    .expect("insert legacy admin");

    db.execute(Statement::from_sql_and_values(
        backend,
        "INSERT INTO site_settings (site_name, allow_propose_person, captcha_provider) VALUES (?, ?, ?)",
        vec!["迁移测试站点".into(), false.into(), "none".into()],
    ))
    .await
    .expect("insert legacy settings");

    db.execute(Statement::from_sql_and_values(
        backend,
        "INSERT INTO persons(name,avatar_path,created_at) VALUES('legacy person','letter-test.svg',?)",
        [now.into()],
    )).await.unwrap();

    for (content, sort_order) in [(FIRST_CONTENT, 20_i32), (SECOND_CONTENT, 10_i32)] {
        db.execute(Statement::from_sql_and_values(
            backend,
            "INSERT INTO quotes (
                content, status, created_at, pinned, sort_order, published_at
             ) VALUES (?, ?, ?, ?, ?, ?)",
            vec![
                content.into(),
                "approved".into(),
                now.into(),
                false.into(),
                sort_order.into(),
                now.into(),
            ],
        ))
        .await
        .expect("insert legacy quote");
    }

    db.execute(Statement::from_sql_and_values(backend,
        "INSERT INTO quotes(content,status,pinned,sort_order,published_at,created_at,place_after_id) VALUES(?, 'pending',0,0,?,?,1)",
        vec!["queued".into(),now.into(),now.into()])).await.unwrap();
    db.execute(Statement::from_sql_and_values(backend,
        "INSERT INTO quotes(content,status,pinned,sort_order,published_at,created_at,reviewed_by,person_id) VALUES(?, 'approved',1,0,?,?,1,1)",
        vec!["pinned".into(),now.into(),now.into()])).await.unwrap();
    Migrator::up(&db, Some(4))
        .await
        .expect("migrate legacy quotes to UUID schema");
    // MySQL can have committed the first DDL but not the migration history.
    db.execute_unprepared("ALTER TABLE quotes ADD COLUMN display_rank BIGINT NULL")
        .await
        .unwrap();
    Migrator::up(&db, None)
        .await
        .expect("resume consistency migration");
    for (table, col) in [
        ("quotes", "display_rank"),
        ("site_settings", "revision"),
        ("admins", "session_version"),
    ] {
        assert!(schema.has_column(table, col).await.unwrap());
    }
    for index in [
        "idx_quotes_rank",
        "idx_quotes_due",
        "idx_quotes_status_pinned",
        "idx_quotes_insert",
        "idx_quotes_person_rank",
    ] {
        assert!(schema.has_index("quotes", index).await.unwrap());
    }
    for sql in [
        "SELECT 1 FROM quotes q JOIN quotes a ON q.place_after_id=a.id WHERE q.content='queued' AND a.display_rank=0",
        "SELECT 1 FROM quotes WHERE pinned=1 AND reviewed_by=1 AND person_id=1 AND display_rank IS NOT NULL",
    ]{
        assert!(db.query_one(Statement::from_string(backend,sql)).await.unwrap().is_some());
    }
    Migrator::up(&db, None)
        .await
        .expect("migration rerun should be idempotent");

    let schema = SchemaManager::new(&db);
    assert!(!schema
        .has_column("quotes", "sort_order")
        .await
        .expect("inspect migrated quote schema"));
    assert!(schema
        .has_column("quotes", "proposed_person_avatar_url")
        .await
        .expect("inspect proposed avatar column"));
    assert!(schema
        .has_table("api_keys")
        .await
        .expect("inspect API key table"));
    assert!(schema
        .has_column("admins", "role")
        .await
        .expect("inspect admin role column"));
    assert!(schema
        .has_column("site_settings", "captcha_admin_account_enabled")
        .await
        .expect("inspect account captcha column"));

    let admins = MigratedAdmin::find_by_statement(Statement::from_string(
        backend,
        "SELECT username, role FROM admins ORDER BY id".to_string(),
    ))
    .all(&db)
    .await
    .expect("load migrated admins");
    assert_eq!(admins.len(), 1);
    assert_eq!(admins[0].username, "legacy-admin");
    assert_eq!(admins[0].role, "super_admin");

    let settings = MigratedSettings::find_by_statement(Statement::from_string(
        backend,
        "SELECT captcha_admin_account_enabled FROM site_settings ORDER BY id".to_string(),
    ))
    .all(&db)
    .await
    .expect("load migrated settings");
    assert_eq!(settings.len(), 1);
    assert!(!settings[0].captcha_admin_account_enabled);

    let preview = db
        .query_all(Statement::from_string(
            backend,
            include_str!("../preview_order.sql"),
        ))
        .await
        .unwrap();
    assert_eq!(preview.len(), 3);
    assert!(preview
        .iter()
        .all(|row| row.try_get::<String>("", "order_check").unwrap() == "unchanged"));

    let rows = MigratedQuote::find_by_statement(Statement::from_string(
        backend,
        "SELECT id, content, place_before_id, place_after_id FROM quotes WHERE status='approved' AND pinned=0 ORDER BY display_rank"
            .to_string(),
    ))
    .all(&db)
    .await
    .expect("load migrated quotes");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].content, FIRST_CONTENT);
    assert_eq!(rows[1].content, SECOND_CONTENT);
    assert!(rows
        .iter()
        .all(|row| uuid::Uuid::parse_str(&row.id).is_ok()));
    assert!(rows.iter().any(|row| row.content == FIRST_CONTENT));
    assert!(rows.iter().any(|row| row.content == SECOND_CONTENT));

    let head = rows
        .iter()
        .find(|row| row.place_after_id.is_none())
        .expect("chain head");
    let tail = rows
        .iter()
        .find(|row| row.place_before_id.is_none())
        .expect("chain tail");
    assert_ne!(head.id, tail.id);
    assert_eq!(head.place_before_id.as_deref(), Some(tail.id.as_str()));
    assert_eq!(tail.place_after_id.as_deref(), Some(head.id.as_str()));
    for at in ["1969-07-20T01:02:03.321000Z", "2099-08-20T02:03:04.750123Z"] {
        let at = chrono::DateTime::parse_from_rfc3339(at).unwrap();
        db.execute(Statement::from_sql_and_values(
            backend,
            "UPDATE quotes SET published_at=? WHERE id=?",
            [at.into(), tail.id.clone().into()],
        ))
        .await
        .unwrap();
        let result = db
            .query_one(Statement::from_sql_and_values(
                backend,
                "SELECT published_at FROM quotes WHERE id=?",
                [tail.id.clone().into()],
            ))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            result
                .try_get::<chrono::DateTime<chrono::FixedOffset>>("", "published_at")
                .unwrap(),
            at
        );
    }
    if backend == DatabaseBackend::Sqlite {
        assert!(db
            .query_all(Statement::from_string(backend, "PRAGMA foreign_key_check"))
            .await
            .unwrap()
            .is_empty());
    }
}

#[tokio::test]
async fn sqlite_recovers_interrupted_swap_with_or_without_bad_history_entry() {
    for bad_history in [true, false] {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        Migrator::up(&db, Some(LEGACY_MIGRATION_COUNT))
            .await
            .unwrap();
        db.execute_unprepared("INSERT INTO quotes(content,status,created_at,published_at) VALUES('original','approved','2025-01-01T08:00:00+08:00','2025-01-01T08:00:00+08:00')").await.unwrap();
        db.execute_unprepared("ALTER TABLE quotes RENAME TO quotes_legacy")
            .await
            .unwrap();
        db.execute_unprepared("CREATE TABLE quotes_new (id TEXT,place_after_id TEXT)")
            .await
            .unwrap();
        if bad_history {
            db.execute_unprepared("INSERT INTO seaql_migrations(version,applied_at) VALUES('m20260823_000001_quote_uuid_chain',1)").await.unwrap();
        }
        Migrator::up(&db, None).await.unwrap();
        Migrator::up(&db, None).await.unwrap();
        let schema = SchemaManager::new(&db);
        assert!(schema.has_table("quotes_interrupted_backup").await.unwrap());
        assert!(schema.has_index("quotes", "idx_quotes_rank").await.unwrap());
        assert!(db.query_one(Statement::from_string(DatabaseBackend::Sqlite,"SELECT 1 FROM quotes WHERE content='original' AND display_rank=0 AND published_at LIKE '2025-01-01T00:00:00%'")).await.unwrap().is_some());
        assert!(db
            .query_all(Statement::from_string(
                DatabaseBackend::Sqlite,
                "PRAGMA foreign_key_check"
            ))
            .await
            .unwrap()
            .is_empty());
    }
}

#[tokio::test]
async fn sqlite_failed_swap_rolls_back_and_preserves_legacy_rows() {
    let db = Database::connect("sqlite::memory:").await.unwrap();
    Migrator::up(&db, Some(LEGACY_MIGRATION_COUNT))
        .await
        .unwrap();
    db.execute_unprepared("CREATE TABLE quotes_legacy (sentinel TEXT)")
        .await
        .unwrap();
    assert!(Migrator::up(&db, None).await.is_err());
    let schema = SchemaManager::new(&db);
    assert!(schema.has_column("quotes", "sort_order").await.unwrap());
    assert!(schema
        .has_column("quotes_legacy", "sentinel")
        .await
        .unwrap());
    assert_eq!(
        Migrator::get_applied_migrations(&db).await.unwrap().len(),
        LEGACY_MIGRATION_COUNT as usize
    );
}

#[tokio::test]
async fn sqlite_uuid_upgrade_retains_disconnected_runs_and_detaches_missing_people() {
    let db = Database::connect("sqlite::memory:").await.unwrap();
    Migrator::up(&db, Some(10)).await.unwrap();
    db.execute_unprepared("PRAGMA foreign_keys=OFF")
        .await
        .unwrap();
    for (id, after, before, when) in [
        ("a", None, Some("b"), "2005-01-02T03:04:05Z"),
        ("b", Some("a"), None, "1990-01-02T03:04:05Z"),
        ("c", Some("gone"), Some("d"), "2004-01-02T03:04:05Z"),
        ("d", Some("c"), None, "1998-01-02T03:04:05Z"),
        ("e", Some("f"), Some("f"), "2003-01-02T03:04:05Z"),
        ("f", Some("e"), Some("e"), "2002-01-02T03:04:05Z"),
    ] {
        db.execute(Statement::from_sql_and_values(DatabaseBackend::Sqlite,
            "INSERT INTO quotes(id,person_id,reviewed_by,status,content,published_at,created_at,place_after_id,place_before_id)
             VALUES(?,999,999,'approved','fragment',?,?,?,?)",vec![
               id.into(),when.into(),when.into(),after.map(str::to_owned).into(),before.map(str::to_owned).into()
             ])).await.unwrap();
    }
    db.execute_unprepared("PRAGMA foreign_keys=ON")
        .await
        .unwrap();
    Migrator::up(&db, None).await.unwrap();
    let rows=MigratedQuote::find_by_statement(Statement::from_string(DatabaseBackend::Sqlite,
        "SELECT id,content,place_before_id,place_after_id FROM quotes WHERE person_id IS NULL AND reviewed_by IS NULL AND status='approved' ORDER BY display_rank"))
        .all(&db).await.unwrap();
    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["a", "b", "c", "d", "e", "f"]
    );
    assert_eq!(rows[2].place_after_id.as_deref(), Some("gone"));
    assert_eq!(rows[5].place_before_id.as_deref(), Some("e"));
    let preview = db
        .query_all(Statement::from_string(
            DatabaseBackend::Sqlite,
            include_str!("../preview_order.sql"),
        ))
        .await
        .unwrap();
    assert_eq!(preview.len(), rows.len());
    assert_eq!(
        preview[0].try_get::<String>("", "order_check").unwrap(),
        "unchanged"
    );
    assert_eq!(
        preview[2].try_get::<String>("", "order_check").unwrap(),
        "review"
    );
    assert_eq!(
        preview[5].try_get::<String>("", "order_check").unwrap(),
        "review"
    );
    assert!(db
        .query_all(Statement::from_string(
            DatabaseBackend::Sqlite,
            "PRAGMA foreign_key_check"
        ))
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn fresh_database_initializes_the_site_once_and_preserves_it() {
    let db = Database::connect("sqlite::memory:").await.unwrap();
    Migrator::up(&db, None).await.unwrap();
    db.execute_unprepared("UPDATE site_settings SET site_name='custom'")
        .await
        .unwrap();
    Migrator::up(&db, None).await.unwrap();
    let rows = db
        .query_all(Statement::from_string(
            DatabaseBackend::Sqlite,
            "SELECT id,site_name,revision FROM site_settings",
        ))
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0].try_get::<String>("", "site_name").unwrap(),
        "custom"
    );
    assert_eq!(rows[0].try_get::<i64>("", "revision").unwrap(), 0);
}
