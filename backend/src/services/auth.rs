use crate::{logging::AuditContext, state::AppState};
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::{extract::FromRequestParts, http::request::Parts};
use rand_core::OsRng;
use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, PaginatorTrait, QueryFilter};
use tower_sessions::Session;

use crate::entities::admins;
use crate::error::{AppError, AppResult};

const SESSION_ADMIN_ID: &str = "admin_id";
const SESSION_VERSION: &str = "session_version";

// Keep the permit inside the worker even if the HTTP future is cancelled.
static PASSWORD_WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
async fn password_job<T: Send + 'static>(
    job: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    let permit = PASSWORD_WORKERS
        .acquire()
        .await
        .map_err(|_| AppError::internal("password worker unavailable"))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        job()
    })
    .await
    .map_err(|_| AppError::internal("password worker failed"))?
}

pub async fn establish_session(
    session: &Session,
    admin: &admins::Model,
    audit: &AuditContext,
) -> AppResult<()> {
    session.cycle_id().await?;
    session.insert(SESSION_ADMIN_ID, admin.id).await?;
    session
        .insert(SESSION_VERSION, admin.session_version)
        .await?;
    audit.set_actor(admin);
    Ok(())
}

// Extractors perform the identity lookup once and supply the same actor to
// auditing. Changes to roles/deletions also check permission in the transaction.
pub struct Admin(pub admins::Model);
pub struct SuperAdmin;

impl FromRequestParts<AppState> for Admin {
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> AppResult<Self> {
        let session = parts
            .extensions
            .get::<Session>()
            .ok_or_else(|| AppError::internal("missing session middleware"))?;
        let admin = require_admin(session, &state.db).await?;
        if let Some(ctx) = parts.extensions.get::<AuditContext>() {
            ctx.set_actor(&admin);
        }
        Ok(Admin(admin))
    }
}
impl FromRequestParts<AppState> for SuperAdmin {
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> AppResult<Self> {
        let Admin(admin) = Admin::from_request_parts(parts, state).await?;
        if admin.role != ROLE_SUPER_ADMIN {
            return Err(AppError::forbidden("需要超级管理员权限"));
        }
        Ok(SuperAdmin)
    }
}
pub const ROLE_SUPER_ADMIN: &str = "super_admin";
pub const ROLE_ADMIN: &str = "admin";

pub async fn hash_password(password: &str) -> AppResult<String> {
    let password = password.to_owned();
    password_job(move || {
        let salt = SaltString::generate(&mut OsRng);
        let hash = Argon2::default()
            .hash_password(password.as_bytes(), &salt)
            .map_err(|e| AppError::internal(format!("hash password failed: {e}")))?
            .to_string();
        Ok(hash)
    })
    .await
}

pub async fn verify_password(password: &str, password_hash: &str) -> AppResult<bool> {
    if password.chars().take(129).count() > 128 {
        return Ok(false);
    }
    let (password, password_hash) = (password.to_owned(), password_hash.to_owned());
    password_job(move || {
        let parsed = PasswordHash::new(&password_hash)
            .map_err(|e| AppError::internal(format!("invalid password hash: {e}")))?;
        Ok(Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok())
    })
    .await
}

pub async fn require_admin<C>(session: &Session, db: &C) -> AppResult<admins::Model>
where
    C: ConnectionTrait,
{
    let admin_id: Option<i64> = session.get(SESSION_ADMIN_ID).await?;
    let Some(admin_id) = admin_id else {
        return Err(AppError::unauthorized("未登录"));
    };
    let admin = admins::Entity::find_by_id(admin_id)
        .one(db)
        .await?
        .ok_or_else(|| AppError::unauthorized("会话无效，请重新登录"))?;
    let version = session.get::<i64>(SESSION_VERSION).await?;
    if version != Some(admin.session_version) {
        session.flush().await?;
        return Err(AppError::unauthorized("密码已修改，请重新登录"));
    }
    Ok(admin)
}

pub async fn require_super_admin<C>(session: &Session, db: &C) -> AppResult<admins::Model>
where
    C: ConnectionTrait,
{
    let admin = require_admin(session, db).await?;
    if admin.role != ROLE_SUPER_ADMIN {
        return Err(AppError::forbidden("需要超级管理员权限"));
    }
    Ok(admin)
}

pub async fn admin_count<C>(db: &C) -> AppResult<u64>
where
    C: ConnectionTrait,
{
    Ok(admins::Entity::find().count(db).await?)
}

pub async fn super_admin_count<C>(db: &C) -> AppResult<u64>
where
    C: ConnectionTrait,
{
    Ok(admins::Entity::find()
        .filter(admins::Column::Role.eq(ROLE_SUPER_ADMIN))
        .count(db)
        .await?)
}

pub async fn find_admin_by_username(
    db: &impl ConnectionTrait,
    username: &str,
) -> AppResult<Option<admins::Model>> {
    Ok(admins::Entity::find()
        .filter(admins::Column::Username.eq(username))
        .one(db)
        .await?)
}
