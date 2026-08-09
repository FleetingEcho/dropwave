//! 单端口复用:同一个监听端口上同时提供 HTTP(SPA + 信令)和 TURN 中继。
//!
//! ## 为什么要挤在一个端口
//!
//! 企业防火墙和 VPN 常常只放行 443。把 TURN 挤进 443,对防火墙来说这台机器
//! 就只是「一个 HTTPS 网站」,没有额外端口需要开,也没有可疑特征。
//! 这是「公司 VPN 下也能传」这个需求的落点(PLAN.md §1.2)。
//!
//! ## 靠首字节分流
//!
//! 三类流量的首字节互不重叠,peek 一个字节就够:
//!
//! | 首字节 | 协议 |
//! |---|---|
//! | `0x16` | TLS 握手 |
//! | `0x00..=0x03` | STUN(TURN 连接的第一条消息) |
//! | 其余(ASCII `G` `P` `H` …) | 明文 HTTP |
//!
//! ## ⚠️ 为什么不看 ChannelData
//!
//! ChannelData 的首字节是 `0x40..=0x7F`(通道号 0x4000 起),这段和 ASCII
//! 大写字母**完全重叠** —— `G`=0x47、`H`=0x48、`D`=0x44、`O`=0x4F,
//! 把它当成 TURN 的话,`GET` / `HEAD` / `DELETE` / `OPTIONS` 请求会被
//! 全部误判,网站直接打不开。单看一个字节无法区分二者。
//!
//! 但这不影响正确性:**TURN 连接的第一条消息必然是 STUN Allocate 请求**,
//! ChannelData 只在分配建立之后才可能出现,那时连接早已归属 TURN,
//! 后续字节由 TcpMuxConn 的分帧器处理,不再经过这里。
//! 所以连接分类只需认 STUN 那一段。

use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::extract::connect_info::ConnectInfo;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as HyperBuilder;
use tokio::net::{TcpListener, TcpStream};
use tower::Service;

use crate::tcpmux::TcpMuxConn;

/// peek 的超时。慢连接或扫描器不应无限占着一个任务。
const PEEK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// 首字节决定的流量类型
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    Http,
    Turn,
    Tls,
}

/// 按首字节判定协议。
pub fn classify(first: u8) -> Protocol {
    match first {
        0x16 => Protocol::Tls,
        // STUN 消息类型高 2 位为 00,方法号很小。TURN 连接的第一条消息
        // 必然是 Allocate 请求,所以只认这一段就够(详见模块注释)。
        0x00..=0x03 => Protocol::Turn,
        // 其余一律当 HTTP。**不要**把 ChannelData 的 0x40..=0x7F 加进来:
        // 那会吃掉 GET/HEAD/DELETE/OPTIONS,让网站彻底打不开。
        _ => Protocol::Http,
    }
}

/// 在单个端口上同时服务 HTTP 与 TURN。
///
/// `turn_mux` 为 None 时所有非 HTTP 流量直接断开。
pub async fn serve(
    listener: TcpListener,
    app: Router,
    turn_mux: Option<Arc<TcpMuxConn>>,
    mut shutdown: impl Future<Output = ()> + Unpin,
) {
    loop {
        let accepted = tokio::select! {
            r = listener.accept() => r,
            _ = &mut shutdown => break,
        };

        let (stream, peer) = match accepted {
            Ok(v) => v,
            Err(err) => {
                tracing::warn!(error = %err, "accept 失败");
                continue;
            }
        };

        let app = app.clone();
        let mux = turn_mux.clone();
        tokio::spawn(async move {
            if let Err(err) = dispatch(stream, peer, app, mux).await {
                tracing::debug!(%peer, error = %err, "连接处理结束");
            }
        });
    }
}

async fn dispatch(
    stream: TcpStream,
    peer: SocketAddr,
    app: Router,
    turn_mux: Option<Arc<TcpMuxConn>>,
) -> anyhow::Result<()> {
    let mut probe = [0u8; 1];
    let n = tokio::time::timeout(PEEK_TIMEOUT, stream.peek(&mut probe))
        .await
        .map_err(|_| anyhow::anyhow!("首字节等待超时"))??;
    if n == 0 {
        return Ok(()); // 空连接
    }

    match classify(probe[0]) {
        Protocol::Turn => {
            let Some(mux) = turn_mux else {
                tracing::debug!(%peer, "收到 TURN 流量但未启用中继,断开");
                return Ok(());
            };
            let (r, w) = stream.into_split();
            mux.attach(peer, r, w).await;
            Ok(())
        }
        Protocol::Tls => {
            // P5c:TLS 终结后还要再分流一次(HTTPS vs turns:)。
            // 证书需要真实域名,待部署阶段接入。
            tracing::debug!(%peer, "收到 TLS 流量,但 TLS 终结尚未启用");
            Ok(())
        }
        Protocol::Http => serve_http(stream, peer, app).await,
    }
}

/// 手动把一条连接交给 axum。
///
/// 不能用 `axum::serve` —— 它要独占 listener,而我们已经把连接接管了。
/// 代价是 `ConnectInfo` 得自己塞进扩展里(信令要用它取客户端 IP 做限流)。
async fn serve_http(stream: TcpStream, peer: SocketAddr, app: Router) -> anyhow::Result<()> {
    let hyper_svc =
        hyper::service::service_fn(move |mut req: hyper::Request<hyper::body::Incoming>| {
            // service_fn 要 Fn,而 Router::call 要 &mut self —— 每次克隆一份。
            // Router 的 clone 只是 Arc 计数,开销可忽略。
            let mut svc = app.clone();
            req.extensions_mut().insert(ConnectInfo(peer));
            svc.call(req)
        });

    HyperBuilder::new(TokioExecutor::new())
        .serve_connection_with_upgrades(TokioIo::new(stream), hyper_svc)
        .await
        .map_err(|err| anyhow::anyhow!("HTTP 连接出错: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_tls_handshake() {
        assert_eq!(classify(0x16), Protocol::Tls);
    }

    #[test]
    fn classifies_stun() {
        // STUN Binding Request / Allocate 等,首字节都在 0x00..=0x03
        assert_eq!(classify(0x00), Protocol::Turn);
        assert_eq!(classify(0x01), Protocol::Turn);
        assert_eq!(classify(0x03), Protocol::Turn);
    }

    #[test]
    /// ChannelData 的首字节区间和 ASCII 大写字母重叠,**不能**用于连接分类。
    /// 这里显式锁住:0x40 段必须归 HTTP,否则 GET/HEAD/DELETE/OPTIONS 全废。
    fn channel_data_range_must_not_be_classified_as_turn() {
        for b in 0x40u8..=0x7f {
            assert_eq!(
                classify(b),
                Protocol::Http,
                "0x{b:02x} 不能被当成 TURN —— 会和 HTTP 方法名冲突"
            );
        }
    }

    #[test]
    /// HTTP 方法名首字母不能被误判成 TURN,否则网站直接打不开
    fn http_methods_are_not_turn() {
        for m in ["GET", "POST", "PUT", "HEAD", "DELETE", "OPTIONS", "PATCH"] {
            let first = m.as_bytes()[0];
            assert_eq!(
                classify(first),
                Protocol::Http,
                "{m} 的首字节 0x{first:02x} 被误判"
            );
        }
        // HTTP/2 的连接前言是 "PRI * HTTP/2.0"
        assert_eq!(classify(b'P'), Protocol::Http);
    }
}
