//! 内置 TURN 中继(P5a:UDP)。
//!
//! 为什么要自带 TURN:纯 STUN 打洞在对称 NAT 和企业网络下会失败(约 8~15%)。
//! 中继本身**不吃内存** —— 不落盘,只是把字节从 socket A 搬到 socket B,
//! 每条中继连接的常驻内存就是收发缓冲区(64KB 级)。100 路并发约 50MB。
//! 真正的成本是出网带宽和 CPU。
//!
//! 凭据用 TURN REST 短时效方案(RFC 5389 §10.2 的长期凭据 + 时间窗用户名):
//!   username = <过期时间戳>
//!   password = base64(HMAC-SHA1(shared_secret, username))
//! 签发端(ice.rs)和校验端(这里)共用 crate 提供的同一组函数,不会跑偏。
//!
//! ⚠️ 尚未覆盖:TURN over TCP/TLS(P5b)。企业防火墙常整体封 UDP,
//! 那种环境下要靠 443 端口复用才能过 —— 见 PLAN.md §1.2。

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use anyhow::{Context, Result};
use tokio::net::UdpSocket;
use tokio::time::Duration;
use turn::auth::LongTermAuthHandler;
use turn::relay::relay_static::RelayAddressGeneratorStatic;
use turn::server::Server;
use turn::server::config::{ConnConfig, ServerConfig};
use webrtc_util::vnet::net::Net;

use crate::tcpmux::TcpMuxConn;

/// TURN 运行配置。缺任何一项都视为「不启用 TURN」,只发 STUN。
#[derive(Debug, Clone)]
pub struct TurnConfig {
    /// HMAC 共享密钥,同时用于签发和校验凭据
    pub secret: String,
    /// 对外公布的中继地址。必须是客户端可达的公网 IP。
    pub public_ip: IpAddr,
    /// TURN 监听端口
    pub port: u16,
    /// realm,随便取但两端要一致
    pub realm: String,
}

impl TurnConfig {
    /// 从环境变量读取。密钥或公网 IP 缺失即返回 None(降级为纯 STUN)。
    pub fn from_env() -> Option<Self> {
        let secret = std::env::var("DROPWAVE_TURN_SECRET").ok()?;
        if secret.trim().is_empty() {
            return None;
        }
        let public_ip: IpAddr = std::env::var("DROPWAVE_PUBLIC_IP").ok()?.parse().ok()?;
        let port = std::env::var("DROPWAVE_TURN_PORT")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(3478);
        let realm = std::env::var("DROPWAVE_TURN_REALM").unwrap_or_else(|_| "dropwave".to_string());
        Some(Self {
            secret,
            public_ip,
            port,
            realm,
        })
    }
}

/// 已启动的 TURN 服务,持有句柄以便优雅关闭。
pub struct TurnServer {
    inner: Server,
    /// TCP 侧的多路复用 Conn。demux 把 TURN 流量交到这里。
    tcp_mux: Arc<TcpMuxConn>,
}

fn relay_generator(cfg: &TurnConfig) -> Box<RelayAddressGeneratorStatic> {
    Box::new(RelayAddressGeneratorStatic {
        // 对外公布的地址:客户端会把中继流量发到这里
        relay_address: cfg.public_ip,
        // 实际绑定的地址:0.0.0.0 让内核挑端口
        address: "0.0.0.0".to_owned(),
        net: Arc::new(Net::new(None)),
    })
}

impl TurnServer {
    pub async fn start(cfg: &TurnConfig) -> Result<Self> {
        let bind: SocketAddr = format!("0.0.0.0:{}", cfg.port)
            .parse()
            .context("TURN 监听地址非法")?;
        let socket = UdpSocket::bind(bind)
            .await
            .with_context(|| format!("TURN 无法绑定 {bind}"))?;

        // TCP 侧不自己监听端口 —— 连接由 demux 从复用端口上分流过来。
        // local_addr 只是报给 TURN 看的,填复用端口即可。
        let tcp_mux = TcpMuxConn::new(bind);

        let server = Server::new(ServerConfig {
            conn_configs: vec![
                ConnConfig {
                    conn: Arc::new(socket),
                    relay_addr_generator: relay_generator(cfg),
                },
                ConnConfig {
                    conn: tcp_mux.clone(),
                    relay_addr_generator: relay_generator(cfg),
                },
            ],
            realm: cfg.realm.clone(),
            auth_handler: Arc::new(LongTermAuthHandler::new(cfg.secret.clone())),
            channel_bind_timeout: Duration::from_secs(600),
            alloc_close_notify: None,
        })
        .await
        .context("TURN 服务启动失败")?;

        tracing::info!(
            udp_port = cfg.port,
            public_ip = %cfg.public_ip,
            realm = %cfg.realm,
            "TURN 中继已启动(UDP + 复用端口上的 TCP)"
        );
        Ok(Self {
            inner: server,
            tcp_mux,
        })
    }

    /// 交给 demux,用于把分流出来的 TURN/TCP 连接喂进来。
    pub fn tcp_mux(&self) -> Arc<TcpMuxConn> {
        self.tcp_mux.clone()
    }

    pub async fn shutdown(self) {
        if let Err(err) = self.inner.close().await {
            tracing::warn!(error = %err, "TURN 关闭时出错");
        }
    }
}
