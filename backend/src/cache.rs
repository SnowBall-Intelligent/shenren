use bytes::Bytes;
use sha2::{Digest, Sha256};

// Revalidate against the committed rows. An in-memory LRU would become stale
// on another instance's writes and at scheduled publication boundaries.
pub struct CachedBody {
    pub bytes: Bytes,
    pub etag: String,
}
pub fn cached_or_raw(body: Vec<u8>) -> CachedBody {
    let digest = Sha256::digest(&body);
    CachedBody {
        bytes: body.into(),
        etag: format!("\"{digest:x}\""),
    }
}
