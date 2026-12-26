use crate::{
    entities::site_settings,
    error::{AppError, AppResult},
};
use sea_orm::{
    ConnectionTrait, DatabaseConnection, DatabaseTransaction, EntityTrait, QueryOrder,
    TransactionTrait,
};

use std::{
    future::Future,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

tokio::task_local! {
    static COMMIT_STARTED: Arc<AtomicBool>;
}

// Cancellation is safe up to the final COMMIT. Once sent, wait for the real
// outcome instead of returning a 408 while the database still commits.
pub async fn with_deadline<F: Future>(
    duration: Duration,
    future: F,
) -> Result<F::Output, tokio::time::error::Elapsed> {
    let started = Arc::new(AtomicBool::new(false));
    let task = COMMIT_STARTED.scope(started.clone(), future);
    tokio::pin!(task);
    match tokio::time::timeout(duration, &mut task).await {
        Err(_) if started.load(Ordering::Acquire) => {
            tracing::warn!("request deadline reached during commit; waiting for database outcome");
            Ok(task.await)
        }
        result => result,
    }
}

pub async fn commit(tx: DatabaseTransaction) -> AppResult<()> {
    let _ = COMMIT_STARTED.try_with(|flag| flag.store(true, Ordering::Release));
    tx.commit().await?;
    Ok(())
}

// If the client disconnects after COMMIT has begun, finish reconciling the
// uploaded files with its result, independently of the response future.
pub async fn commit_with_files(
    tx: DatabaseTransaction,
    after: impl FnOnce() + Send + 'static,
) -> AppResult<()> {
    let _ = COMMIT_STARTED.try_with(|flag| flag.store(true, Ordering::Release));
    tokio::spawn(async move {
        tx.commit().await?;
        after();
        Ok(())
    })
    .await
    .map_err(|_| AppError::internal("avatar finalization failed"))?
}

// Pending-only changes need the same serialization, without invalidating
// public pagination or revealing the arrival of a private submission.
pub async fn lock(db: &DatabaseConnection) -> AppResult<DatabaseTransaction> {
    let tx = db.begin().await?;
    tx.execute_unprepared("UPDATE site_settings SET revision=revision")
        .await?;
    Ok(tx)
}

// First statement acquires the database's write lock (SQLite), or the shared
// site row lock (MySQL), before making any decisions from mutable data.
// Rollback on cancellation rolls the revision back as well.
pub async fn begin(
    db: &DatabaseConnection,
    expected: Option<i64>,
) -> AppResult<DatabaseTransaction> {
    let tx = db.begin().await?;
    let change = tx
        .execute_unprepared("UPDATE site_settings SET revision=revision+1")
        .await?;
    if change.rows_affected() == 0 {
        return Err(AppError::internal("missing settings"));
    }
    if let Some(value) = expected {
        if revision(&tx).await? - 1 != value {
            return Err(AppError::conflict("内容已发生变化，请刷新后重试"));
        }
    }
    Ok(tx)
}
pub async fn revision<C: ConnectionTrait>(db: &C) -> AppResult<i64> {
    use sea_orm::QuerySelect;
    site_settings::Entity::find()
        .select_only()
        .column(site_settings::Column::Revision)
        .order_by_asc(site_settings::Column::Id)
        .into_tuple::<i64>()
        .one(db)
        .await?
        .ok_or_else(|| AppError::internal("missing site settings"))
}
pub fn page_bounds(page: Option<u64>, size: Option<u64>, max: u64) -> AppResult<(u64, u64)> {
    let (page, size) = (page.unwrap_or(1), size.unwrap_or(20));
    if !(1..=max).contains(&size) || page == 0 || page > i64::MAX as u64 / size {
        return Err(AppError::bad_request(format!(
            "页码或每页数量无效，每页允许 1 至 {max} 条"
        )));
    }
    Ok((page, size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_the_final_commit_phase_can_finish_past_the_deadline() {
        let limit = Duration::from_millis(20);
        assert!(with_deadline(limit, std::future::pending::<()>())
            .await
            .is_err());

        let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared("CREATE TABLE items (id INTEGER)")
            .await
            .unwrap();
        let tx = db.begin().await.unwrap();
        tx.execute_unprepared("INSERT INTO items VALUES (1)")
            .await
            .unwrap();
        let result = with_deadline(limit, async {
            commit(tx).await.unwrap();
            tokio::time::sleep(limit * 2).await;
            1
        })
        .await;
        assert_eq!(result.unwrap(), 1);
    }
}
