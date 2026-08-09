//! DropWave 服务端:axum + rust-embed + WebSocket 信令。
//!
//! 拆成 lib 而非只有 bin,是为了让 `tests/` 下的集成测试能直接
//! 复用 [`app`] 构建路由,不必启外部进程。

pub mod assets;
pub mod demux;
pub mod framing;
pub mod ice;
pub mod proto;
pub mod room;
pub mod signaling;
pub mod tcpmux;
pub mod turn;

use std::sync::Arc;

use axum::Router;
use axum::routing::get;
use tower_http::compression::CompressionLayer;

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
pub fn app(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/healthz", get(signaling::healthz))
        .route("/ws", get(signaling::ws_handler))
        // 其余全部交给静态资源 handler(内含 SPA fallback)
        .fallback(get(assets::serve))
        // br 压缩即可,不做构建期预压缩
        .layer(CompressionLayer::new().br(true))
        .with_state(state)
}
