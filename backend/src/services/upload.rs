use std::path::{Path, PathBuf};

use axum::extract::Multipart;
use uuid::Uuid;

use crate::error::{AppError, AppResult};

const MAX_AVATAR_BYTES: usize = 5 * 1024 * 1024;
const MAX_AVATAR_URL_LEN: usize = 2048;
const LETTER_PALETTE: [&str; 8] = [
    "#5c6bc0", "#26a69a", "#ef5350", "#ab47bc", "#42a5f5", "#66bb6a", "#ffa726", "#8d6e63",
];

pub type AvatarFile = Vec<u8>;

pub struct PreparedAvatar {
    pub path: String,
    cleanup: Option<PathBuf>,
}
impl PreparedAvatar {
    fn write(root: PathBuf, filename: String, bytes: &[u8]) -> AppResult<Self> {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(root.join(&filename))?;
        let guard = Self {
            path: filename,
            cleanup: Some(root),
        };
        let result = file.write_all(bytes);
        drop(file);
        result?;
        Ok(guard)
    }
    pub fn persist(mut self) {
        self.cleanup = None;
    }
}
impl Drop for PreparedAvatar {
    fn drop(&mut self) {
        if let Some(root) = &self.cleanup {
            delete_avatar_file(root, &self.path);
        }
    }
}

static AVATAR_WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub struct PersonMultipart {
    pub reset_avatar: bool,
    pub name: String,
    pub avatar: Option<AvatarFile>,
    pub qq_avatar_url: Option<String>,
    pub avatar_url: Option<String>,
}

pub struct ApproveMultipart {
    pub revision: Option<i64>,
    pub reset_avatar: bool,
    pub place_before_id: Option<String>,
    pub place_after_id: Option<String>,
    pub qq_public_confirmed: bool,
    pub published_at: Option<String>,
    pub clear_position: bool,
    pub person_id: Option<i64>,
    pub create_person_name: Option<String>,
    pub avatar: Option<AvatarFile>,
    pub qq_avatar_url: Option<String>,
    pub avatar_url: Option<String>,
}

async fn save_avatar(uploads_dir: &Path, data: Vec<u8>) -> AppResult<PreparedAvatar> {
    if data.is_empty() || data.len() > MAX_AVATAR_BYTES {
        return Err(AppError::bad_request("头像不能为空且最大 5 MiB"));
    }
    let permit = AVATAR_WORKERS
        .acquire()
        .await
        .map_err(|_| AppError::internal("avatar worker unavailable"))?;
    let root = uploads_dir.to_owned();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        use image::{ImageFormat, ImageReader, Limits};
        let invalid =
            || AppError::bad_request("头像须为有效的 JPG、PNG、GIF 或 WebP，宽高最多 4096 像素");
        let format = image::guess_format(&data).map_err(|_| invalid())?;
        let ext = match format {
            ImageFormat::Jpeg => "jpg",
            ImageFormat::Png => "png",
            ImageFormat::Gif => "gif",
            ImageFormat::WebP => "webp",
            _ => return Err(invalid()),
        };
        let mut reader = ImageReader::with_format(std::io::Cursor::new(&data), format);
        let mut limits = Limits::default();
        limits.max_image_width = Some(4096);
        limits.max_image_height = Some(4096);
        limits.max_alloc = Some(64 * 1024 * 1024);
        reader.limits(limits);
        reader.decode().map_err(|_| invalid())?;
        let filename = format!("{}.{}", Uuid::new_v4(), ext);
        PreparedAvatar::write(root, filename, &data)
    })
    .await
    .map_err(|_| AppError::internal("avatar task failed"))?
}

pub fn name_initial(name: &str) -> char {
    name.chars().find(|c| !c.is_whitespace()).unwrap_or('?')
}

pub fn is_letter_avatar(path: &str) -> bool {
    path.strip_prefix("letter-")
        .and_then(|p| p.strip_suffix(".svg"))
        .is_some_and(|s| Uuid::parse_str(s).is_ok())
}

pub fn parse_avatar_url(raw: &str) -> AppResult<Option<String>> {
    let s = raw.trim();
    if s.is_empty() {
        return Ok(None);
    }
    if s.len() > MAX_AVATAR_URL_LEN {
        return Err(AppError::bad_request("头像 URL 过长"));
    }
    let url = url::Url::parse(s).map_err(|_| AppError::bad_request("头像 URL 无效"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > MAX_AVATAR_URL_LEN
    {
        return Err(AppError::bad_request(
            "请填写不含账号信息的 HTTP 或 HTTPS 地址",
        ));
    }
    Ok(Some(url.to_string()))
}

pub fn is_qq(path: Option<&str>) -> bool {
    path.and_then(|s| url::Url::parse(s).ok()).is_some_and(|u| {
        let host = u.host_str().unwrap_or_default().trim_end_matches('.');
        (host == "qlogo.cn" || host.ends_with(".qlogo.cn"))
            && u.query_pairs()
                .any(|(k, _)| matches!(k.as_ref(), "dst_uin" | "nk"))
    })
}

pub fn qq_avatar_url(raw: &str) -> AppResult<Option<String>> {
    let qq = raw.trim();
    if qq.is_empty() {
        return Ok(None);
    }
    if !(5..=20).contains(&qq.len())
        || qq.starts_with('0')
        || !qq.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(AppError::bad_request("QQ 号须为 5–20 位非零开头数字"));
    }
    Ok(Some(format!(
        "https://q2.qlogo.cn/headimg_dl?dst_uin={qq}&spec=0"
    )))
}

/// File upload wins over URL; otherwise generate a first-character SVG.
pub async fn resolve_new_avatar(
    uploads_dir: &Path,
    name: &str,
    avatar: Option<AvatarFile>,
    qq_avatar_url: Option<String>,
    avatar_url: Option<String>,
) -> AppResult<PreparedAvatar> {
    if let Some(data) = avatar {
        return save_avatar(uploads_dir, data).await;
    }
    if let Some(path) = qq_avatar_url.or(avatar_url) {
        return Ok(PreparedAvatar {
            path,
            cleanup: None,
        });
    }
    let ch = name_initial(name);
    let fill = palette_color(name);
    let glyph = xml_escape_char(ch);
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
  <rect width="128" height="128" rx="64" fill="{fill}"/>
  <text x="64" y="64" text-anchor="middle" dominant-baseline="central" fill="#ffffff" font-size="58" font-family="system-ui, 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', sans-serif">{glyph}</text>
</svg>
"##
    );
    let filename = format!("letter-{}.svg", Uuid::new_v4());
    let root = uploads_dir.to_path_buf();
    tokio::task::spawn_blocking(move || PreparedAvatar::write(root, filename, svg.as_bytes()))
        .await
        .map_err(|_| AppError::internal("letter avatar task failed"))?
}

fn palette_color(name: &str) -> &'static str {
    let mut h: u32 = 0;
    for b in name.as_bytes() {
        h = h.wrapping_mul(31).wrapping_add(u32::from(*b));
    }
    LETTER_PALETTE[(h as usize) % LETTER_PALETTE.len()]
}

fn xml_escape_char(c: char) -> String {
    match c {
        '&' => "&amp;".into(),
        '<' => "&lt;".into(),
        '>' => "&gt;".into(),
        '"' => "&quot;".into(),
        '\'' => "&apos;".into(),
        _ => c.to_string(),
    }
}

/// Collect all text fields and optional avatar file from multipart.
pub async fn parse_person_multipart(mut multipart: Multipart) -> AppResult<PersonMultipart> {
    let mut reset_avatar = false;
    let mut qq_public_confirmed = false;
    let mut name: Option<String> = None;
    let mut avatar: Option<AvatarFile> = None;
    let mut qq_avatar_url_value: Option<String> = None;
    let mut avatar_url: Option<String> = None;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|_| AppError::bad_request("multipart 解析失败"))?
    {
        let field_name = field.name().unwrap_or("").to_string();
        match field_name.as_str() {
            "reset_avatar" => {
                reset_avatar = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("选项格式不正确"))?
                    == "true"
            }
            "qq_public_confirmed" => {
                qq_public_confirmed = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("选项格式不正确"))?
                    == "true"
            }
            "name" => {
                let text = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("读取 name 失败"))?;
                name = Some(text.trim().to_string());
            }
            "avatar_url" => {
                let text = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("读取头像 URL 失败"))?;
                avatar_url = parse_avatar_url(&text)?;
            }
            "qq" => {
                let text = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("读取 QQ 号失败"))?;
                qq_avatar_url_value = qq_avatar_url(&text)?;
            }
            "avatar" => {
                let data = field
                    .bytes()
                    .await
                    .map_err(|_| AppError::bad_request("读取头像失败"))?;
                if data.is_empty() || data.len() > MAX_AVATAR_BYTES {
                    return Err(AppError::bad_request("头像不能为空且最大 5 MiB"));
                }
                avatar = Some(data.to_vec());
            }
            _ => {}
        }
    }

    let name = name
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::bad_request("名称不能为空"))?;
    if (qq_avatar_url_value.is_some() || is_qq(avatar_url.as_deref())) && !qq_public_confirmed {
        return Err(AppError::bad_request("请确认 QQ 号将随头像链接公开"));
    }
    Ok(PersonMultipart {
        reset_avatar,
        name,
        avatar,
        qq_avatar_url: qq_avatar_url_value,
        avatar_url,
    })
}

pub async fn parse_approve_multipart(mut multipart: Multipart) -> AppResult<ApproveMultipart> {
    let mut qq_public_confirmed = false;
    let mut reset_avatar = false;
    let mut place_before_id = None;
    let mut place_after_id = None;
    let mut published_at = None;
    let mut clear_position = false;
    let mut revision = None;
    let mut person_id: Option<i64> = None;
    let mut create_person_name: Option<String> = None;
    let mut avatar: Option<AvatarFile> = None;
    let mut qq_avatar_url_value: Option<String> = None;
    let mut avatar_url: Option<String> = None;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|_| AppError::bad_request("multipart 解析失败"))?
    {
        let field_name = field.name().unwrap_or("").to_string();
        match field_name.as_str() {
            "qq_public_confirmed" => {
                qq_public_confirmed = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("选项格式不正确"))?
                    == "true"
            }
            "place_before_id" => {
                place_before_id = Some(
                    field
                        .text()
                        .await
                        .map_err(|_| AppError::bad_request("位置无效"))?,
                )
            }
            "place_after_id" => {
                place_after_id = Some(
                    field
                        .text()
                        .await
                        .map_err(|_| AppError::bad_request("位置无效"))?,
                )
            }
            "reset_avatar" => {
                reset_avatar = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("头像选项无效"))?
                    == "true"
            }
            "published_at" => {
                published_at = Some(
                    field
                        .text()
                        .await
                        .map_err(|_| AppError::bad_request("发布时间无效"))?,
                )
            }
            "clear_position" => {
                clear_position = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("选项格式不正确"))?
                    == "true"
            }
            "revision" => {
                let raw = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("版本无效"))?;
                revision = Some(
                    raw.trim()
                        .parse()
                        .map_err(|_| AppError::bad_request("版本无效"))?,
                );
            }
            "person_id" => {
                let text = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("读取 person_id 失败"))?;
                let text = text.trim();
                if !text.is_empty() {
                    person_id = Some(
                        text.parse()
                            .map_err(|_| AppError::bad_request("person_id 无效"))?,
                    );
                }
            }
            "create_person_name" | "name" => {
                let text = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("读取神人名称失败"))?;
                let text = text.trim().to_string();
                if !text.is_empty() {
                    create_person_name = Some(text);
                }
            }
            "avatar_url" => {
                let text = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("读取头像 URL 失败"))?;
                avatar_url = parse_avatar_url(&text)?;
            }
            "qq" => {
                let text = field
                    .text()
                    .await
                    .map_err(|_| AppError::bad_request("读取 QQ 号失败"))?;
                qq_avatar_url_value = qq_avatar_url(&text)?;
            }
            "avatar" => {
                let data = field
                    .bytes()
                    .await
                    .map_err(|_| AppError::bad_request("读取头像失败"))?;
                if data.is_empty() || data.len() > MAX_AVATAR_BYTES {
                    return Err(AppError::bad_request("头像不能为空且最大 5 MiB"));
                }
                avatar = Some(data.to_vec());
            }
            _ => {}
        }
    }

    Ok(ApproveMultipart {
        revision,
        qq_public_confirmed,
        published_at,
        clear_position,
        reset_avatar,
        place_before_id,
        place_after_id,
        person_id,
        create_person_name,
        avatar,
        qq_avatar_url: qq_avatar_url_value,
        avatar_url,
    })
}

pub fn delete_avatar_file(uploads_dir: &Path, avatar_path: &str) {
    let owned = avatar_path.rsplit_once('.').is_some_and(|(name, ext)| {
        matches!(ext, "jpg" | "png" | "gif" | "webp") && Uuid::parse_str(name).is_ok()
    }) || is_letter_avatar(avatar_path);
    if !owned {
        return;
    }
    let full: PathBuf = uploads_dir.join(avatar_path);
    if let Err(err) = std::fs::remove_file(full) {
        if err.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(kind=?err.kind(),"failed to remove old avatar");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn staged_files_are_removed_on_cancel_and_other_files_are_untouched() {
        let root = std::env::temp_dir().join(format!("avatar-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let file = format!("{}.png", Uuid::new_v4());
        let guard = PreparedAvatar::write(root.clone(), file.clone(), b"pending").unwrap();
        assert!(root.join(&file).exists());
        drop(guard);
        assert!(!root.join(&file).exists());
        let guard = PreparedAvatar::write(root.clone(), file.clone(), b"complete").unwrap();
        guard.persist();
        assert!(root.join(&file).exists());
        std::fs::write(root.join("manual.png"), b"keep").unwrap();
        delete_avatar_file(&root, "manual.png");
        assert!(root.join("manual.png").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
