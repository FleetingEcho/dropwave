//! DropWave 可执行入口。
//!
//! 环境变量:
//! - `DROPWAVE_ADDR` —— 监听地址,默认 `0.0.0.0:8080`
//! - `RUST_LOG`      —— 日志级别,默认 `info`

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Context;
use dropwave::{AppState, Hub, TurnConfig, app, demux, turn::TurnServer};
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
    // 启动即清空上传目录:上次进程崩溃留下的孤儿文件只能在这里回收(§8.7 第 3 条)
    match hub.relay_store().purge_all() {
        Ok(n) if n > 0 => tracing::warn!(count = n, "启动清理:回收了上次遗留的中转文件"),
        Ok(_) => {}
        Err(err) => tracing::error!(%err, "启动清理上传目录失败,上传模式可能不可用"),
    }
    // 后台 TTL 回收任务
    let sweeper = hub.spawn_sweeper();

    // TURN 是可选的:没配密钥/公网 IP 就只发 STUN,本地开发照常能跑
    let turn_cfg = TurnConfig::from_env();
    let turn_server = match turn_cfg.as_ref() {
        Some(cfg) => match TurnServer::start(cfg).await {
            Ok(srv) => Some(srv),
            Err(err) => {
                // 中继起不来不该拖垮整个服务 —— 直连仍然可用
                tracing::error!(error = %err, "TURN 启动失败,降级为纯 STUN");
                None
            }
        },
        None => {
            tracing::info!(
                "未配置 TURN(需 DROPWAVE_TURN_SECRET + DROPWAVE_PUBLIC_IP),\
                 严格 NAT 环境下可能无法连通"
            );
            None
        }
    };
    // TURN 启动失败时不下发 turn: 地址,免得客户端白等一轮 ICE
    let advertised_turn = if turn_server.is_some() {
        turn_cfg
    } else {
        None
    };

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .with_context(|| format!("无法监听 {addr}"))?;
    let local = listener.local_addr().unwrap_or(addr);
    tracing::info!("DropWave 已启动,监听 http://{local}");

    let state = AppState::new(hub, advertised_turn);
    // 同一端口上按首字节分流 HTTP 与 TURN/TCP —— 企业防火墙只需放行这一个端口
    let tcp_mux = turn_server.as_ref().map(|s| s.tcp_mux());
    demux::serve(listener, app(state), tcp_mux, Box::pin(shutdown_signal())).await;

    sweeper.abort();
    if let Some(srv) = turn_server {
        srv.shutdown().await;
    }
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
