//! DropWave 服务端:axum + rust-embed + WebSocket 信令。
//!
//! 拆成 lib 而非只有 bin,是为了让 `tests/` 下的集成测试能直接
//! 复用 [`app`] 构建路由,不必启外部进程。

pub mod assets;
pub mod demux;
pub mod framing;
pub mod ice;
pub mod proto;
pub mod relay;
pub mod room;
pub mod signaling;
pub mod tcpmux;
pub mod turn;

use std::sync::Arc;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::routing::{get, post};
use tower_http::compression::CompressionLayer;

pub use relay::{RelayLimits, RelayStore};
pub use room::Hub;
pub use turn::TurnConfig;

/// 全局共享状态。
///
/// 房间管理(`hub`)和网络配置(`turn`)是两件事,不塞进 Hub。
pub struct AppState {
    pub hub: Arc<Hub>,
    /// None 表示未启用 TURN,只下发 STUN
    pub turn: Option<TurnConfig>,
}

impl AppState {
    pub fn new(hub: Arc<Hub>, turn: Option<TurnConfig>) -> Arc<Self> {
        Arc::new(Self { hub, turn })
    }
}

/// 构建完整的应用路由(PROTOCOL.md §7)。
///
/// | 方法 | 路径 | 说明 |
/// |---|---|---|
/// | GET | `/healthz` | 健康检查 |
/// | GET | `/ws` | WebSocket 信令升级 |
/// | GET | `/*` | 嵌入的 SPA,未匹配回落 index.html |
///
/// 中转文件的三个 `/api/rooms/…` 路由(PROTOCOL.md §8.5)**刻意不套压缩层**:
/// 传的是已压缩的用户文件,再压一遍纯属浪费 CPU,而且压缩会重写
/// `Content-Length`、破坏 Range 语义。
pub fn app(state: Arc<AppState>) -> Router {
    let files = Router::new()
        .route(
            "/api/rooms/{code}/files",
            // 上传是裸字节流,绝不能受默认 2 MiB 请求体上限约束;
            // 真正的把关是 relay.rs 里边写边算的配额。
            post(relay::upload).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/api/rooms/{code}/files/{id}",
            get(relay::download).delete(relay::remove),
        );

    Router::new()
        .route("/healthz", get(signaling::healthz))
        .route("/ws", get(signaling::ws_handler))
        // 其余全部交给静态资源 handler(内含 SPA fallback)
        .fallback(get(assets::serve))
        // br 压缩即可,不做构建期预压缩。只覆盖上面这些路由
        .layer(CompressionLayer::new().br(true))
        .merge(files)
        .with_state(state)
}
