use crate::error::{AppError, AppResult};

pub const MAX_QUOTE_CHARS: usize = 2000;
pub const MAX_SOURCE_CHARS: usize = 500;
pub const MAX_PERSON_NAME_CHARS: usize = 128;
pub const MAX_PROPOSED_NAME_CHARS: usize = 64;
pub const MAX_SITE_NAME_CHARS: usize = 128;
pub const MAX_SITE_TEXT_CHARS: usize = 2000;

pub fn normalize_quote_content(raw: &str) -> AppResult<String> {
    if raw.len() > MAX_QUOTE_CHARS * 16 {
        return Err(AppError::bad_request("言论内容过长"));
    }
    let content = sanitize_links(&clean_markdown(raw.trim()));
    if content.trim().is_empty() {
        return Err(AppError::bad_request("言论内容不能为空"));
    }
    if content.chars().count() > MAX_QUOTE_CHARS {
        return Err(AppError::bad_request("言论内容过长"));
    }

    Ok(content)
}

pub fn normalize_source(raw: Option<String>) -> AppResult<Option<String>> {
    let Some(s) = raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if s.chars().count() > MAX_SOURCE_CHARS {
        return Err(AppError::bad_request("来源过长"));
    }
    Ok(Some(s))
}

pub fn normalize_person_name(raw: &str) -> AppResult<String> {
    let name = raw.trim().to_string();
    if name.is_empty() {
        return Err(AppError::bad_request("名称不能为空"));
    }
    if name.chars().count() > MAX_PERSON_NAME_CHARS {
        return Err(AppError::bad_request("神人名称过长"));
    }
    Ok(name)
}

pub fn normalize_proposed_name(raw: &str) -> AppResult<String> {
    let name = raw.trim().to_string();
    if name.is_empty() {
        return Err(AppError::bad_request("神人名称不能为空"));
    }
    if name.chars().count() > MAX_PROPOSED_NAME_CHARS {
        return Err(AppError::bad_request("神人名称过长"));
    }
    Ok(name)
}

pub fn normalize_site_name(raw: &str) -> AppResult<String> {
    let name = raw.trim().to_string();
    if name.is_empty() {
        return Err(AppError::bad_request("站点名称不能为空"));
    }
    if name.chars().count() > MAX_SITE_NAME_CHARS {
        return Err(AppError::bad_request("站点名称过长"));
    }
    Ok(name)
}

pub fn normalize_site_text(raw: Option<String>) -> AppResult<Option<String>> {
    let Some(s) = raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if s.chars().count() > MAX_SITE_TEXT_CHARS {
        return Err(AppError::bad_request("文本过长"));
    }
    Ok(Some(s))
}

// CommonMark treats the type parameter in Vec<T> as an HTML fragment.
// Preserve single-letter type variables adjacent to type names, but never
// reinterpret a real one-letter HTML tag (such as <B> or <I>) as code.
fn type_parameter(prefix: &str, raw: &str) -> bool {
    let [b'<', letter @ b'A'..=b'Z', b'>'] = raw.as_bytes() else {
        return false;
    };
    if b"ABIPQSU".contains(letter) {
        return false;
    }
    prefix
        .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .next()
        .and_then(|s| s.as_bytes().first())
        .is_some_and(u8::is_ascii_uppercase)
}

// Edit the parser's source spans, not the surrounding Markdown. Inline code,
// fenced code, comparisons and autolinks are distinct from HTML events.
fn clean_markdown(input: &str) -> String {
    use pulldown_cmark::{Event, Parser, Tag};
    let mut result = String::with_capacity(input.len());
    let mut cursor = 0;
    for (event, span) in Parser::new(input).into_offset_iter() {
        if span.start < cursor {
            continue;
        }
        let raw = &input[span.clone()];
        let replacement = match event {
            Event::InlineHtml(_) if type_parameter(&input[..span.start], raw) => continue,
            Event::InlineHtml(_) => String::new(),
            Event::Start(Tag::HtmlBlock) => strip_block_tags(raw),
            _ => continue,
        };
        result.push_str(&input[cursor..span.start]);
        result.push_str(&replacement);
        cursor = span.end;
    }
    result.push_str(&input[cursor..]);
    result.trim().to_owned()
}

// Removing HTML can reveal Markdown which was previously parsed as raw
// HTML. Check the resulting document, so the same link policy still applies.
fn sanitize_links(input: &str) -> String {
    use pulldown_cmark::{Event, LinkType, Parser, Tag};
    let mut result = String::with_capacity(input.len());
    let mut cursor = 0;
    for (event, span) in Parser::new(input).into_offset_iter() {
        if span.start < cursor {
            continue;
        }
        if let Event::Start(
            Tag::Link {
                dest_url,
                link_type,
                ..
            }
            | Tag::Image {
                dest_url,
                link_type,
                ..
            },
        ) = event
        {
            if link_type == LinkType::Email || url_allowed(dest_url.as_ref()) {
                continue;
            }
            let raw = &input[span.clone()];
            result.push_str(&input[cursor..span.start]);
            if let Some(label) = raw
                .strip_prefix('[')
                .and_then(|v| v.rsplit_once("]("))
                .map(|p| p.0)
            {
                result.push_str(&format!("[{label}](#)"));
            } else {
                result.push_str("[链接](#)");
            }
            cursor = span.end;
        }
    }
    result.push_str(&input[cursor..]);
    result
}

fn strip_block_tags(raw: &str) -> String {
    // Parse each HTML block in inline context. Only discard the parser's
    // tag spans so text containing '<' and '>' remains intact.
    use pulldown_cmark::{Event, Parser};
    // Prevent a later line from starting another block. Offsets remain byte-for-byte
    // aligned with the original so that ordinary line breaks survive unchanged.
    let s = format!("x {}", raw.replace(['\r', '\n'], " "));
    let mut out = String::new();
    let mut cursor = 2;
    for (event, span) in Parser::new(&s).into_offset_iter() {
        if matches!(event, Event::InlineHtml(_))
            && span.start >= cursor
            && !type_parameter(&s[..span.start], &s[span.clone()])
        {
            out.push_str(&raw[cursor - 2..span.start - 2]);
            cursor = span.end;
        }
    }
    out.push_str(&raw[cursor - 2..]);
    out
}

fn url_allowed(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower == "#"
        || lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_comparisons_and_code() {
        for text in [
            "A < B, then C",
            "1 < 2 && 3 > 2",
            "Vec<T> and Option<K>",
            "\x60Vec<T>\x60",
            "<https://example.com>",
            "\x60<script>\x60",
            "\x60[a](not-a-url)\x60",
            "\x60\x60\x60html\n<a>\n\x60\x60\x60",
        ] {
            assert_eq!(normalize_quote_content(text).unwrap(), text);
        }
        assert_eq!(normalize_quote_content("<div>abc</div>").unwrap(), "abc");
        assert_eq!(
            normalize_quote_content("<div\n class=\"x\">A < B</div>").unwrap(),
            "A < B"
        );
        assert_eq!(
            normalize_quote_content("Vec<B>bold</B>").unwrap(),
            "Vecbold"
        );
    }
    #[test]
    fn strips_tags_and_bad_links() {
        let s =
            normalize_quote_content("hello <script>x</script> [a](javascript:alert(1))").unwrap();
        assert!(!s.to_ascii_lowercase().contains("<script"));
        assert!(s.contains("[a](#)"));
        let block = normalize_quote_content("<div>\n[a](javascript:alert(1))\n</div>").unwrap();
        assert_eq!(block, "[a](#)");
        assert_eq!(
            normalize_quote_content("<div>first\nsecond\n</div>").unwrap(),
            "first\nsecond"
        );
        assert_eq!(
            normalize_quote_content("<div class=\"a>b\">A < B</div>").unwrap(),
            "A < B"
        );
        assert_eq!(
            normalize_quote_content("text <br/> next").unwrap(),
            "text  next"
        );
        assert_eq!(
            normalize_quote_content("<b>bold</b> [mail](mailto:me@example.org)").unwrap(),
            "bold [mail](mailto:me@example.org)"
        );
    }
}
