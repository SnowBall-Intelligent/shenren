use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Extension, Multipart, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use sea_orm::{
    AccessMode, ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, IsolationLevel,
    PaginatorTrait, QueryFilter, QueryOrder, QuerySelect, Set, TransactionTrait,
};
use serde::{Deserialize, Serialize};
use tower_sessions::Session;

use crate::entities::{admins, persons, quotes, site_settings};
use crate::error::{AppError, AppResult};
use crate::logging::AuditContext;
use crate::routes::public::{
    ensure_site_settings, public_captcha, PersonBrief, PublicCaptcha, SiteResponse,
};
use crate::services::auth::{
    admin_count, establish_session, find_admin_by_username, hash_password, require_admin,
    require_super_admin, super_admin_count, verify_password, Admin, SuperAdmin, ROLE_ADMIN,
    ROLE_SUPER_ADMIN,
};
use crate::services::captcha::CaptchaPayload;
use crate::services::sanitize::{normalize_person_name, normalize_site_name, normalize_site_text};
use crate::services::upload::{
    delete_avatar_file, is_letter_avatar, name_initial, parse_avatar_url, parse_person_multipart,
    resolve_new_avatar, PreparedAvatar,
};
use crate::services::write::{self, page_bounds};
use crate::state::AppState;

#[derive(Serialize)]
pub struct BootstrapStatus {
    pub needs_setup: bool,
    pub has_admins: bool,
}

#[derive(Deserialize)]
pub struct SetupBody {
    pub username: String,
    pub password: String,
}

#[derive(Deserialize)]
pub struct LoginBody {
    pub username: String,
    pub password: String,
}

#[derive(Serialize)]
pub struct AdminInfo {
    pub id: i64,
    pub username: String,
    pub role: String,
    pub created_at: chrono::DateTime<chrono::FixedOffset>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn admin_info(admin: &admins::Model, message: Option<&str>) -> AdminInfo {
    AdminInfo {
        id: admin.id,
        username: admin.username.clone(),
        role: admin.role.clone(),
        created_at: admin.created_at,
        message: message.map(str::to_string),
    }
}

#[derive(Serialize)]
pub struct AdminSelfInfo {
    pub id: i64,
    pub username: String,
    pub role: String,
    pub created_at: chrono::DateTime<chrono::FixedOffset>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub captcha: Option<PublicCaptcha>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn admin_self_info(
    admin: &admins::Model,
    settings: &site_settings::Model,
    message: Option<&str>,
) -> AdminSelfInfo {
    AdminSelfInfo {
        id: admin.id,
        username: admin.username.clone(),
        role: admin.role.clone(),
        created_at: admin.created_at,
        captcha: settings
            .captcha_admin_account_enabled
            .then(|| public_captcha(settings)),
        message: message.map(str::to_string),
    }
}

#[derive(Deserialize)]
pub struct CreateAdminBody {
    pub username: String,
    pub password: String,
    pub role: Option<String>,
}

#[derive(Deserialize)]
pub struct UpdateAdminRoleBody {
    pub role: String,
}

#[derive(Deserialize)]
pub struct UpdateMeBody {
    pub username: String,
    pub current_password: String,
    pub new_password: Option<String>,
    pub captcha: Option<CaptchaPayload>,
}

#[derive(Deserialize)]
pub struct UpdateSettingsBody {
    #[serde(alias = "name")]
    pub site_name: String,
    pub description: Option<String>,
    pub logo_url: Option<String>,
    pub footer: Option<String>,
    pub allow_propose_person: bool,
}

#[derive(Deserialize)]
pub struct AdminQuotesQuery {
    pub status: Option<String>,
    pub page: Option<u64>,
    pub page_size: Option<u64>,
    pub q: Option<String>,
    pub pinned: Option<bool>,
    pub recent: Option<bool>,
}

#[derive(Serialize)]
pub struct AdminQuoteItem {
    pub id: String,
    pub person_id: Option<i64>,
    pub proposed_person_name: Option<String>,
    pub proposed_person_avatar_url: Option<String>,
    pub position_preview: Option<String>,
    pub place_before_id: Option<String>,
    pub place_after_id: Option<String>,
    pub content: String,
    pub source: Option<String>,
    pub status: String,
    pub pinned: bool,
    pub published_at: chrono::DateTime<chrono::FixedOffset>,
    pub created_at: chrono::DateTime<chrono::FixedOffset>,
    pub reviewed_at: Option<chrono::DateTime<chrono::FixedOffset>>,
    pub reviewed_by: Option<i64>,
    pub person: Option<PersonBrief>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

pub(super) fn admin_quote_item(
    q: quotes::Model,
    person: Option<PersonBrief>,
    message: Option<&str>,
) -> AdminQuoteItem {
    AdminQuoteItem {
        position_preview: None,
        place_before_id: (q.status != quotes::status::APPROVED)
            .then_some(q.place_before_id)
            .flatten(),
        place_after_id: (q.status != quotes::status::APPROVED)
            .then_some(q.place_after_id)
            .flatten(),
        id: q.id,
        person_id: q.person_id,
        proposed_person_name: q.proposed_person_name,
        proposed_person_avatar_url: q.proposed_person_avatar_url,
        content: q.content,
        source: q.source,
        status: q.status,
        pinned: q.pinned,
        published_at: q.published_at,
        created_at: q.created_at,
        reviewed_at: q.reviewed_at,
        reviewed_by: q.reviewed_by,
        person,
        message: message.map(str::to_string),
    }
}

#[derive(Serialize)]
pub struct PaginatedAdminQuotes {
    pub items: Vec<AdminQuoteItem>,
    pub revision: i64,
    pub page: u64,
    pub page_size: u64,
    pub total: u64,
}

#[derive(Serialize)]
pub struct PersonAdminItem {
    pub quote_count: u64,
    pub id: i64,
    pub name: String,
    pub avatar_url: String,
    pub created_at: chrono::DateTime<chrono::FixedOffset>,
}

fn validate_admin_username(username: &str) -> AppResult<String> {
    let username = username.trim().to_string();
    if username.is_empty() || username.chars().count() > 64 {
        return Err(AppError::bad_request("用户名无效"));
    }
    Ok(username)
}

fn validate_admin_password(password: &str) -> AppResult<String> {
    if password.trim().is_empty() || password.chars().count() < 6 {
        return Err(AppError::bad_request("密码至少 6 位"));
    }
    if password.chars().count() > 128 {
        return Err(AppError::bad_request("密码过长"));
    }
    Ok(password.to_string())
}

fn validate_credentials(username: &str, password: &str) -> AppResult<(String, String)> {
    Ok((
        validate_admin_username(username)?,
        validate_admin_password(password)?,
    ))
}

fn validate_admin_role(role: Option<&str>) -> AppResult<String> {
    match role.unwrap_or(ROLE_ADMIN) {
        ROLE_SUPER_ADMIN => Ok(ROLE_SUPER_ADMIN.to_string()),
        ROLE_ADMIN => Ok(ROLE_ADMIN.to_string()),
        _ => Err(AppError::bad_request("角色无效")),
    }
}

pub async fn bootstrap_status(State(state): State<AppState>) -> AppResult<Json<BootstrapStatus>> {
    let count = admin_count(&state.db).await?;
    Ok(Json(BootstrapStatus {
        needs_setup: count == 0,
        has_admins: count > 0,
    }))
}

pub async fn setup(
    State(state): State<AppState>,
    session: Session,
    Extension(audit): Extension<AuditContext>,
    Json(body): Json<SetupBody>,
) -> AppResult<(StatusCode, Json<AdminInfo>)> {
    audit.set_username(&body.username);
    let count = admin_count(&state.db).await?;
    if count > 0 {
        return Err(AppError::forbidden("已完成初始化，无法再次执行 setup"));
    }

    let (username, password) = validate_credentials(&body.username, &body.password)?;
    let password_hash = hash_password(&password).await?;
    let now = Utc::now().fixed_offset();
    let tx = write::lock(&state.db).await?;
    if admin_count(&tx).await? != 0 {
        return Err(AppError::forbidden("已完成初始化"));
    }
    let admin = admins::ActiveModel {
        username: Set(username),
        password_hash: Set(password_hash),
        role: Set(ROLE_SUPER_ADMIN.to_string()),
        created_at: Set(now),
        ..Default::default()
    }
    .insert(&tx)
    .await?;
    write::commit(tx).await?;
    audit.set_resource_id(admin.id);

    establish_session(&session, &admin, &audit).await?;

    Ok((
        StatusCode::CREATED,
        Json(admin_info(&admin, Some("初始化成功"))),
    ))
}

pub async fn login(
    State(state): State<AppState>,
    session: Session,
    Extension(audit): Extension<AuditContext>,
    Json(body): Json<LoginBody>,
) -> AppResult<Json<AdminInfo>> {
    audit.set_username(&body.username);
    let username = body.username.trim();
    let admin = find_admin_by_username(&state.db, username).await?;
    let password_ok = match &admin {
        Some(admin) => verify_password(&body.password, &admin.password_hash).await?,
        None => {
            verify_password(&body.password, &state.dummy_password_hash).await?;
            false
        }
    };
    let admin = match (admin, password_ok) {
        (Some(admin), true) => admin,
        _ => return Err(AppError::unauthorized("用户名或密码错误")),
    };

    establish_session(&session, &admin, &audit).await?;

    Ok(Json(admin_info(&admin, Some("登录成功"))))
}

pub async fn logout(
    State(state): State<AppState>,
    session: Session,
    Extension(audit): Extension<AuditContext>,
) -> AppResult<StatusCode> {
    if let Ok(admin) = require_admin(&session, &state.db).await {
        audit.set_actor(&admin);
    }
    session.flush().await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn me(
    State(state): State<AppState>,
    Admin(admin): Admin,
) -> AppResult<Json<AdminSelfInfo>> {
    let settings = ensure_site_settings(&state).await?;
    Ok(Json(admin_self_info(&admin, &settings, None)))
}

pub async fn update_me(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    session: Session,
    Admin(admin): Admin,
    Extension(audit): Extension<AuditContext>,
    Json(body): Json<UpdateMeBody>,
) -> AppResult<Json<AdminSelfInfo>> {
    let username = validate_admin_username(&body.username)?;
    let new_password = body
        .new_password
        .as_deref()
        .filter(|p| !p.is_empty())
        .map(validate_admin_password)
        .transpose()?;

    if username == admin.username && new_password.is_none() {
        return Err(AppError::bad_request("用户名或密码至少修改一项"));
    }
    if body.current_password.is_empty()
        || !verify_password(&body.current_password, &admin.password_hash).await?
    {
        return Err(AppError::bad_request("当前密码错误"));
    }

    let settings = ensure_site_settings(&state).await?;
    if settings.captcha_admin_account_enabled {
        if crate::services::captcha::parse_providers(&settings).is_empty() {
            return Err(AppError::internal("账号修改人机验证已开启但未配置验证厂商"));
        }
        let ip = state.config.client_ip(&headers, addr);
        crate::services::captcha::verify_captcha(&settings, body.captcha.as_ref(), Some(ip))
            .await?;
    }

    if let Some(existing) = find_admin_by_username(&state.db, &username).await? {
        if existing.id != admin.id {
            return Err(AppError::conflict("用户名已存在"));
        }
    }

    use sea_orm::sea_query::Expr;
    let changed = new_password.is_some();
    let mut update = admins::Entity::update_many()
        .col_expr(admins::Column::Username, Expr::value(username))
        .filter(admins::Column::Id.eq(admin.id))
        .filter(admins::Column::Username.eq(&admin.username))
        .filter(admins::Column::SessionVersion.eq(admin.session_version));
    if let Some(password) = new_password {
        update = update
            .col_expr(
                admins::Column::PasswordHash,
                Expr::value(hash_password(&password).await?),
            )
            .col_expr(
                admins::Column::SessionVersion,
                Expr::value(admin.session_version + 1),
            );
    }
    let tx = state.db.begin().await?;
    if update.exec(&tx).await?.rows_affected != 1 {
        return Err(AppError::conflict("账号已发生变化，请重新登录"));
    }
    let updated = admins::Entity::find_by_id(admin.id)
        .one(&tx)
        .await?
        .ok_or_else(|| AppError::unauthorized("账号不存在"))?;
    write::commit(tx).await?;
    audit.set_resource_id(updated.id);
    if changed {
        session.flush().await?;
        tracing::info!(
            admin_id = updated.id,
            "account credentials changed, sessions revoked"
        );
    }

    Ok(Json(admin_self_info(
        &updated,
        &settings,
        Some(if changed {
            "密码已更新，请重新登录"
        } else {
            "账号已更新"
        }),
    )))
}

pub async fn list_admins(
    State(state): State<AppState>,
    _: SuperAdmin,
) -> AppResult<Json<Vec<AdminInfo>>> {
    let rows = admins::Entity::find()
        .order_by_asc(admins::Column::Id)
        .all(&state.db)
        .await?;
    Ok(Json(
        rows.into_iter().map(|a| admin_info(&a, None)).collect(),
    ))
}

pub async fn create_admin(
    State(state): State<AppState>,
    _: SuperAdmin,
    Extension(audit): Extension<AuditContext>,
    Json(body): Json<CreateAdminBody>,
) -> AppResult<(StatusCode, Json<AdminInfo>)> {
    let (username, password) = validate_credentials(&body.username, &body.password)?;
    let role = validate_admin_role(body.role.as_deref())?;

    if find_admin_by_username(&state.db, &username)
        .await?
        .is_some()
    {
        return Err(AppError::conflict("用户名已存在"));
    }

    let password_hash = hash_password(&password).await?;
    let now = Utc::now().fixed_offset();
    let tx = state.db.begin().await?;
    let admin = admins::ActiveModel {
        username: Set(username),
        password_hash: Set(password_hash),
        role: Set(role),
        created_at: Set(now),
        ..Default::default()
    }
    .insert(&tx)
    .await?;
    write::commit(tx).await?;
    audit.set_resource_id(admin.id);

    Ok((
        StatusCode::CREATED,
        Json(admin_info(&admin, Some("管理员已创建"))),
    ))
}

pub async fn delete_admin(
    State(state): State<AppState>,
    session: Session,
    _: SuperAdmin,
    Path(id): Path<i64>,
) -> AppResult<StatusCode> {
    let transaction = state
        .db
        .begin_with_config(
            Some(IsolationLevel::Serializable),
            Some(AccessMode::ReadWrite),
        )
        .await?;
    let current = require_super_admin(&session, &transaction).await?;
    if current.id == id {
        return Err(AppError::forbidden("不能删除自己的账号"));
    }

    let target = admins::Entity::find_by_id(id)
        .one(&transaction)
        .await?
        .ok_or_else(|| AppError::not_found("管理员不存在"))?;

    if target.role == ROLE_SUPER_ADMIN && super_admin_count(&transaction).await? <= 1 {
        return Err(AppError::forbidden("不能删除最后一名超级管理员"));
    }

    let am: admins::ActiveModel = target.into();
    am.delete(&transaction).await?;
    write::commit(transaction).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn update_admin_role(
    State(state): State<AppState>,
    session: Session,
    _: SuperAdmin,
    Path(id): Path<i64>,
    Json(body): Json<UpdateAdminRoleBody>,
) -> AppResult<Json<AdminInfo>> {
    let transaction = state
        .db
        .begin_with_config(
            Some(IsolationLevel::Serializable),
            Some(AccessMode::ReadWrite),
        )
        .await?;
    let current = require_super_admin(&session, &transaction).await?;
    if current.id == id {
        return Err(AppError::forbidden("不能修改自己的角色"));
    }
    let role = validate_admin_role(Some(&body.role))?;
    let target = admins::Entity::find_by_id(id)
        .one(&transaction)
        .await?
        .ok_or_else(|| AppError::not_found("管理员不存在"))?;

    if target.role == ROLE_SUPER_ADMIN
        && role != ROLE_SUPER_ADMIN
        && super_admin_count(&transaction).await? <= 1
    {
        return Err(AppError::forbidden("不能降级最后一名超级管理员"));
    }

    if target.role == role {
        write::commit(transaction).await?;
        return Ok(Json(admin_info(&target, None)));
    }

    let mut active: admins::ActiveModel = target.into();
    active.role = Set(role);
    let updated = active.update(&transaction).await?;
    write::commit(transaction).await?;
    Ok(Json(admin_info(&updated, Some("角色已更新"))))
}

pub async fn get_settings(
    State(state): State<AppState>,
    _: SuperAdmin,
) -> AppResult<Json<SiteResponse>> {
    let settings = ensure_site_settings(&state).await?;
    Ok(Json(SiteResponse {
        site_name: settings.site_name,
        description: settings.description,
        logo_url: settings.logo_url,
        footer: settings.footer,
        allow_propose_person: settings.allow_propose_person,
        captcha: None,
        message: None,
    }))
}

pub async fn update_settings(
    State(state): State<AppState>,
    _: SuperAdmin,
    Json(body): Json<UpdateSettingsBody>,
) -> AppResult<Json<SiteResponse>> {
    let settings = ensure_site_settings(&state).await?;

    let site_name = normalize_site_name(&body.site_name)?;
    let description = normalize_site_text(body.description)?;
    let footer = normalize_site_text(body.footer)?;
    let logo_url = match body.logo_url {
        Some(raw) => parse_avatar_url(&raw)?,
        None => None,
    };

    let mut am: site_settings::ActiveModel = settings.into();
    am.site_name = Set(site_name);
    am.description = Set(description);
    am.logo_url = Set(logo_url);
    am.footer = Set(footer);
    am.allow_propose_person = Set(body.allow_propose_person);
    let tx = state.db.begin().await?;
    let updated = am.update(&tx).await?;
    write::commit(tx).await?;

    Ok(Json(SiteResponse {
        site_name: updated.site_name,
        description: updated.description,
        logo_url: updated.logo_url,
        footer: updated.footer,
        allow_propose_person: updated.allow_propose_person,
        captcha: None,
        message: Some("已保存".to_string()),
    }))
}

#[derive(Serialize)]
pub struct CaptchaProviderOut {
    pub provider: String,
    pub site_key: Option<String>,
    pub secret_configured: bool,
}

#[derive(Serialize)]
pub struct CaptchaSettingsResponse {
    pub providers: Vec<CaptchaProviderOut>,
    pub account_update_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Deserialize)]
pub struct CaptchaProviderIn {
    pub provider: String,
    pub site_key: Option<String>,
    pub secret: Option<String>,
    #[serde(default)]
    pub keep_secret: bool,
}

#[derive(Deserialize)]
pub struct UpdateCaptchaBody {
    pub providers: Vec<CaptchaProviderIn>,
    #[serde(default)]
    pub account_update_enabled: bool,
}

fn captcha_settings_response(
    settings: &site_settings::Model,
    message: Option<&str>,
) -> CaptchaSettingsResponse {
    let providers = crate::services::captcha::parse_providers(settings)
        .into_iter()
        .map(|item| CaptchaProviderOut {
            provider: item.provider,
            site_key: Some(item.site_key),
            secret_configured: !item.secret.is_empty(),
        })
        .collect();
    CaptchaSettingsResponse {
        providers,
        account_update_enabled: settings.captcha_admin_account_enabled,
        message: message.map(str::to_string),
    }
}

pub async fn get_captcha(
    State(state): State<AppState>,
    _: SuperAdmin,
) -> AppResult<Json<CaptchaSettingsResponse>> {
    let settings = ensure_site_settings(&state).await?;
    Ok(Json(captcha_settings_response(&settings, None)))
}

pub async fn update_captcha(
    State(state): State<AppState>,
    _: SuperAdmin,
    Json(body): Json<UpdateCaptchaBody>,
) -> AppResult<Json<CaptchaSettingsResponse>> {
    let tx = write::lock(&state.db).await?;
    let settings = site_settings::Entity::find()
        .order_by_asc(site_settings::Column::Id)
        .one(&tx)
        .await?
        .ok_or_else(|| AppError::internal("missing site settings"))?;
    let previous = crate::services::captcha::parse_providers(&settings);
    let mut rows = Vec::new();
    for item in body.providers {
        let secret = if item.keep_secret {
            if item.secret.as_deref().is_some_and(|v| !v.is_empty()) {
                return Err(AppError::bad_request("不能同时保留和替换私钥"));
            }
            let saved = previous
                .iter()
                .find(|old| {
                    old.provider == item.provider
                        && Some(old.site_key.as_str()) == item.site_key.as_deref().map(str::trim)
                })
                .ok_or_else(|| AppError::bad_request("更换验证厂商或站点密钥后必须重新填写私钥"))?;
            Some(saved.secret.clone())
        } else {
            item.secret
        };
        rows.push((item.provider, item.site_key, secret));
    }
    let providers = crate::services::captcha::normalize_provider_list(rows)?;
    if body.account_update_enabled && providers.is_empty() {
        return Err(AppError::bad_request(
            "启用账号修改验证前，请先配置至少一个验证厂商",
        ));
    }
    let json = crate::services::captcha::serialize_providers(&providers)?;
    let (legacy_provider, legacy_site_key, legacy_secret) =
        crate::services::captcha::first_as_legacy(&providers);

    let mut am: site_settings::ActiveModel = settings.into();
    am.captcha_providers = Set(Some(json));
    am.captcha_provider = Set(legacy_provider);
    am.captcha_site_key = Set(legacy_site_key);
    am.captcha_secret = Set(legacy_secret);
    am.captcha_admin_account_enabled = Set(body.account_update_enabled);
    let updated = am.update(&tx).await?;
    write::commit(tx).await?;
    Ok(Json(captcha_settings_response(&updated, Some("已保存"))))
}

#[derive(Deserialize)]
pub struct AdminPersonsQuery {
    pub page: Option<u64>,
    pub page_size: Option<u64>,
}

#[derive(Serialize)]
pub struct PaginatedPersons {
    pub items: Vec<PersonAdminItem>,
    pub page: u64,
    pub page_size: u64,
    pub total: u64,
}

pub async fn list_persons_admin(
    State(state): State<AppState>,
    _: Admin,
    Query(query): Query<AdminPersonsQuery>,
) -> AppResult<Json<PaginatedPersons>> {
    let (page, page_size) = page_bounds(query.page, query.page_size, 100)?;
    let pager = persons::Entity::find()
        .order_by_desc(persons::Column::CreatedAt)
        .order_by_desc(persons::Column::Id)
        .paginate(&state.db, page_size);
    let total = pager.num_items().await?;
    let rows = pager.fetch_page(page - 1).await?;
    let ids: Vec<_> = rows.iter().map(|p| p.id).collect();
    let counts: std::collections::HashMap<_, _> = quotes::Entity::find()
        .select_only()
        .column(quotes::Column::PersonId)
        .column_as(quotes::Column::Id.count(), "cnt")
        .filter(quotes::Column::PersonId.is_in(ids))
        .group_by(quotes::Column::PersonId)
        .into_tuple::<(i64, i64)>()
        .all(&state.db)
        .await?
        .into_iter()
        .collect();
    Ok(Json(PaginatedPersons {
        items: rows
            .into_iter()
            .map(|p| {
                let count = counts.get(&p.id).copied().unwrap_or_default() as u64;
                person_item(p, count)
            })
            .collect(),
        page,
        page_size,
        total,
    }))
}

fn person_item(p: persons::Model, quote_count: u64) -> PersonAdminItem {
    PersonAdminItem {
        id: p.id,
        name: p.name,
        avatar_url: AppState::avatar_url(&p.avatar_path),
        created_at: p.created_at,
        quote_count,
    }
}

pub(super) async fn insert_person<C: ConnectionTrait>(
    db: &C,
    name: String,
    avatar: &PreparedAvatar,
) -> AppResult<persons::Model> {
    let person = persons::ActiveModel {
        name: Set(name),
        avatar_path: Set(avatar.path.clone()),
        created_at: Set(Utc::now().fixed_offset()),
        ..Default::default()
    }
    .insert(db)
    .await?;
    Ok(person)
}
pub async fn create_person(
    State(state): State<AppState>,
    _: Admin,
    Extension(audit): Extension<AuditContext>,
    multipart: Multipart,
) -> AppResult<(StatusCode, Json<PersonAdminItem>)> {
    let parsed = parse_person_multipart(multipart).await?;
    let name = normalize_person_name(&parsed.name)?;
    let avatar = resolve_new_avatar(
        state.uploads_dir(),
        &name,
        parsed.avatar,
        parsed.qq_avatar_url,
        parsed.avatar_url,
    )
    .await?;
    let tx = write::lock(&state.db).await?;
    let person = insert_person(&tx, name, &avatar).await?;
    write::commit_with_files(tx, move || avatar.persist()).await?;
    audit.set_resource_id(person.id);
    Ok((StatusCode::CREATED, Json(person_item(person, 0))))
}
pub async fn update_person(
    State(state): State<AppState>,
    _: Admin,
    Path(id): Path<i64>,
    multipart: Multipart,
) -> AppResult<Json<PersonAdminItem>> {
    let mut parsed = parse_person_multipart(multipart).await?;
    let name = normalize_person_name(&parsed.name)?;
    let mut guard = None;
    let tx = write::begin(&state.db, None).await?;
    let old = persons::Entity::find_by_id(id)
        .one(&tx)
        .await?
        .ok_or_else(|| AppError::not_found("神人不存在"))?;
    let mut am: persons::ActiveModel = old.clone().into();
    am.name = Set(name.clone());
    if parsed.avatar.is_some()
        || parsed.qq_avatar_url.is_some()
        || parsed.avatar_url.is_some()
        || parsed.reset_avatar
        || (is_letter_avatar(&old.avatar_path) && name_initial(&name) != name_initial(&old.name))
    {
        let avatar = resolve_new_avatar(
            state.uploads_dir(),
            &name,
            parsed.avatar.take(),
            parsed.qq_avatar_url,
            parsed.avatar_url,
        )
        .await?;
        am.avatar_path = Set(avatar.path.clone());
        guard = Some(avatar);
    }
    let updated = am.update(&tx).await?;
    let count = linked_count(&tx, id).await?;
    write::commit_with_files(tx, move || {
        if let Some(avatar) = guard {
            if old.avatar_path != avatar.path {
                delete_avatar_file(state.uploads_dir(), &old.avatar_path);
            }
            avatar.persist();
        }
    })
    .await?;
    Ok(Json(person_item(updated, count)))
}

async fn linked_count<C: ConnectionTrait>(db: &C, id: i64) -> AppResult<u64> {
    Ok(quotes::Entity::find()
        .filter(quotes::Column::PersonId.eq(id))
        .count(db)
        .await?)
}
pub async fn delete_person(
    State(state): State<AppState>,
    _: Admin,
    Path(id): Path<i64>,
) -> AppResult<StatusCode> {
    let tx = write::begin(&state.db, None).await?;
    let person = persons::Entity::find_by_id(id)
        .one(&tx)
        .await?
        .ok_or_else(|| AppError::not_found("神人不存在"))?;
    let count = linked_count(&tx, id).await?;
    if count > 0 {
        return Err(AppError::conflict(format!(
            "仍关联 {count} 条语录，请先转移后再删除"
        )));
    }
    persons::Entity::delete_by_id(id).exec(&tx).await?;
    write::commit_with_files(tx, move || {
        delete_avatar_file(state.uploads_dir(), &person.avatar_path)
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
pub struct TransferBody {
    target_id: i64,
}
pub async fn transfer_person(
    State(state): State<AppState>,
    _: Admin,
    Path(id): Path<i64>,
    Json(body): Json<TransferBody>,
) -> AppResult<Json<serde_json::Value>> {
    if id == body.target_id {
        return Err(AppError::bad_request("不能转移给同一人物"));
    }
    let tx = write::begin(&state.db, None).await?;
    for pid in [id, body.target_id] {
        if persons::Entity::find_by_id(pid).one(&tx).await?.is_none() {
            return Err(AppError::not_found("人物不存在"));
        }
    }
    let rows = quotes::Entity::update_many()
        .filter(quotes::Column::PersonId.eq(id))
        .col_expr(
            quotes::Column::PersonId,
            sea_orm::sea_query::Expr::value(body.target_id),
        )
        .exec(&tx)
        .await?
        .rows_affected;
    write::commit(tx).await?;
    tracing::info!(
        source_id = id,
        target_id = body.target_id,
        rows,
        "transferred person quotes"
    );
    Ok(Json(
        serde_json::json!({"message":format!("已转移 {rows} 条语录"),"transferred":rows}),
    ))
}
