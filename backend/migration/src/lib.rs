pub use sea_orm_migration::prelude::*;
use sea_orm_migration::sea_orm::{DatabaseBackend, TransactionTrait};

mod m20240818_000001_init;
mod m20260821_000001_captcha;
mod m20260821_000002_captcha_providers;
mod m20260821_000003_quote_indexes;
mod m20260822_000001_quote_placement;
mod m20260822_000002_quote_place_anchor;
mod m20260823_000001_quote_uuid_chain;
mod m20260823_000002_api_keys_and_proposed_avatar;
mod m20260823_000003_admin_roles;
mod m20260823_000004_admin_account_captcha;

mod m20261226_000001_consistency;

pub struct Migrator;
struct Steps;

#[async_trait::async_trait]
impl MigratorTrait for Steps {
    fn migrations() -> Vec<Box<dyn MigrationTrait>> {
        Migrator::migrations()
    }
}

#[async_trait::async_trait]
impl MigratorTrait for Migrator {
    // SQLite DDL and migration bookkeeping must share one physical connection.
    async fn up<'c, C>(db: C, steps: Option<u32>) -> Result<(), DbErr>
    where
        C: IntoSchemaManagerConnection<'c>,
    {
        let conn = db.into_schema_manager_connection();
        if conn.get_database_backend() == DatabaseBackend::Sqlite {
            let tx = conn.begin().await?;
            let manager = SchemaManager::new(&tx);
            m20260823_000001_quote_uuid_chain::recover_interrupted(&manager).await?;
            Steps::up(&tx, steps).await?;
            tx.commit().await
        } else {
            Steps::up(conn, steps).await
        }
    }

    fn migrations() -> Vec<Box<dyn MigrationTrait>> {
        vec![
            Box::new(m20240818_000001_init::Migration),
            Box::new(m20260821_000001_captcha::Migration),
            Box::new(m20260821_000002_captcha_providers::Migration),
            Box::new(m20260821_000003_quote_indexes::Migration),
            Box::new(m20260822_000001_quote_placement::Migration),
            Box::new(m20260822_000002_quote_place_anchor::Migration),
            Box::new(m20260823_000001_quote_uuid_chain::Migration),
            Box::new(m20260823_000002_api_keys_and_proposed_avatar::Migration),
            Box::new(m20260823_000003_admin_roles::Migration),
            Box::new(m20260823_000004_admin_account_captcha::Migration),
            Box::new(m20261226_000001_consistency::Migration),
        ]
    }
}
