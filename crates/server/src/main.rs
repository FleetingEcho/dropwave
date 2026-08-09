//! DropWave 可执行入口。
//!
//! 环境变量:
//! - `DROPWAVE_ADDR` —— 监听地址,默认 `0.0.0.0:8080`
//! - `RUST_LOG`      —— 日志级别,默认 `info`

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Context;
use dropwave::{Hub, app};
use tracing_subscriber::EnvFilter;

/// 默认监听地址。
const DEFAULT_ADDR: &str = "0.0.0.0:8080";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing();

    let addr: SocketAddr = std::env::var("DROPWAVE_ADDR")
        .unwrap_or_else(|_| DEFAULT_ADDR.to_string())
        .parse()
        .context("DROPWAVE_ADDR 不是合法的监听地址")?;

    let hub = Arc::new(Hub::new());
    // 后台 TTL 回收任务
    let sweeper = hub.spawn_sweeper();

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .with_context(|| format!("无法监听 {addr}"))?;
    let local = listener.local_addr().unwrap_or(addr);
    tracing::info!("DropWave 已启动,监听 http://{local}");

    let result = axum::serve(
        listener,
        app(hub).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await;

    sweeper.abort();
    result.context("HTTP 服务异常退出")?;
    tracing::info!("已优雅关闭");
    Ok(())
}

/// 初始化日志。默认 `info`,可用 `RUST_LOG` 覆盖。
fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .init();
}

/// 等待 ctrl-c(以及 Unix 上的 SIGTERM)。
async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(err) = tokio::signal::ctrl_c().await {
            tracing::error!(%err, "无法监听 ctrl-c");
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(err) => tracing::error!(%err, "无法监听 SIGTERM"),
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
    tracing::info!("收到关闭信号,正在退出…");
}
