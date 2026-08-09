//! 嵌入式静态资源(PLAN.md §2「构建要点」)。
//!
//! - **debug 构建**:`rust-embed` 的 `debug-embed` feature 保持关闭,
//!   资源在运行时从文件系统读取,前端 `vite build` 后无需重编译 Rust。
//! - **release 构建**:资源真正嵌入二进制,实现单文件部署。
//!
//! 缓存策略:
//! - `/assets/*` 是带内容 hash 的产物 → `immutable`,一年强缓存
//! - `index.html` 是入口 → `no-cache`,每次校验

use axum::body::Body;
use axum::http::{HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use rust_embed::RustEmbed;

/// 前端构建产物。目录若不存在,由 `build.rs` 创建占位。
#[derive(RustEmbed)]
#[folder = "$CARGO_MANIFEST_DIR/../../web/dist"]
struct Dist;

/// SPA 入口文件名。
const INDEX: &str = "index.html";

/// 一年,单位秒。
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
const NO_CACHE: &str = "no-cache";

/// 静态资源 handler。未命中的路径一律回落到 `index.html`(HTTP 200),
/// 以支持前端 history 路由(PROTOCOL.md §7)。
pub async fn serve(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { INDEX } else { path };
    serve_path(path)
}

/// 按路径取资源;取不到则回落 index.html。
fn serve_path(path: &str) -> Response {
    match Dist::get(path) {
        Some(file) => build_response(path, file.data.into_owned()),
        // SPA fallback:未匹配到的路由返回入口页,状态码 200
        None => match Dist::get(INDEX) {
            Some(file) => build_response(INDEX, file.data.into_owned()),
            None => {
                // 只有前端完全没构建、连占位文件都被删掉时才会走到这里
                tracing::error!("web/dist 中缺少 index.html");
                (StatusCode::NOT_FOUND, "not found").into_response()
            }
        },
    }
}

fn build_response(path: &str, body: Vec<u8>) -> Response {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let cache = if is_hashed_asset(path) {
        IMMUTABLE
    } else {
        NO_CACHE
    };

    let mut res = Response::new(Body::from(body));
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(mime.as_ref())
            .unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    res
}

/// `/assets/**` 下的文件由 vite 带内容 hash,可以永久强缓存。
fn is_hashed_asset(path: &str) -> bool {
    path.starts_with("assets/") && path != INDEX
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 只有 assets/ 下的产物走 immutable 强缓存
    #[test]
    fn cache_policy() {
        assert!(is_hashed_asset("assets/index-a1b2c3.js"));
        assert!(is_hashed_asset("assets/logo-9f8e.svg"));
        assert!(!is_hashed_asset(INDEX));
        assert!(!is_hashed_asset("favicon.ico"));
        assert!(!is_hashed_asset("manifest.webmanifest"));
    }

    /// 未命中路径回落 index.html,且状态码是 200 而不是 404
    #[test]
    fn spa_fallback_is_200() {
        let res = serve_path("room/A2B3C4");
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            NO_CACHE,
            "回落到 index.html 时必须是 no-cache"
        );
        assert_eq!(
            res.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html"
        );
    }
}
