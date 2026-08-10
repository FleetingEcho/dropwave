//! WebSocket 信令(PROTOCOL.md §1)。
//!
//! 每条连接:
//! - 一个写任务消费 mpsc,负责所有出站帧(房间广播也复用这个通道)
//! - 一个读任务处理入站消息
//!
//! 任一方结束即整体清理:退出房间 → 广播 `peer_left` → 房间空则销毁。

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::HeaderMap;
use axum::response::Response;
use futures::{SinkExt, StreamExt};

use crate::AppState;
use crate::ice;
use crate::proto::{ClientMsg, DeviceKind, ErrorCode, Peer, ServerMsg, valid_name};
use crate::room::{Hub, MAX_SIGNAL_BYTES, mask};

/// 多久没收到任何入站帧就主动发 WS ping。
const IDLE_PING_AFTER: Duration = Duration::from_secs(30);
/// 多久没收到任何入站帧就判定连接已死。
const IDLE_DROP_AFTER: Duration = Duration::from_secs(90);
/// 空闲检查的轮询粒度。
const IDLE_TICK: Duration = Duration::from_secs(5);

/// `GET /ws` —— 升级为 WebSocket。
pub async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let ip = client_ip(&headers, addr);
    ws.on_upgrade(move |socket| async move {
        if let Err(err) = run(socket, state, ip).await {
            tracing::debug!(%err, "连接结束");
        }
    })
}

/// 取客户端 IP:优先 `X-Forwarded-For` 的第一段(最靠近客户端的那个),
/// 解析失败则退回 socket 地址。
fn client_ip(headers: &HeaderMap, addr: SocketAddr) -> IpAddr {
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .and_then(|s| s.trim().parse::<IpAddr>().ok())
        .unwrap_or_else(|| addr.ip())
}

/// 单条连接的会话状态。
struct Session {
    /// 本连接的 peer 身份,全生命周期不变(重新加入房间也复用)。
    id: String,
    /// 当前所在房间码。一条连接同时最多属于一个房间。
    room: Option<String>,
    ip: IpAddr,
}

impl Session {
    fn peer(&self, name: String, kind: DeviceKind) -> Peer {
        Peer {
            id: self.id.clone(),
            name,
            kind,
        }
    }
}

async fn run(socket: WebSocket, state: Arc<AppState>, ip: IpAddr) -> anyhow::Result<()> {
    let hub = state.hub.clone();
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Message>();

    // 写任务:所有出站帧的唯一出口
    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if sink.send(msg).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });

    let mut session = Session {
        id: uuid::Uuid::new_v4().simple().to_string(),
        room: None,
        ip,
    };

    // 连接建立后立即下发一次 ICE 配置(PROTOCOL.md §1.3)
    send(
        &tx,
        &ServerMsg::IceServers {
            servers: ice::ice_servers(state.turn.as_ref()),
        },
    );

    let mut last_seen = Instant::now();
    let mut ping_sent = false;
    let mut ticker = tokio::time::interval(IDLE_TICK);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            frame = stream.next() => {
                let Some(frame) = frame else { break };
                let msg = match frame {
                    Ok(m) => m,
                    Err(err) => {
                        tracing::debug!(%err, "WebSocket 读取失败");
                        break;
                    }
                };
                // 任何入站帧(含 pong)都算活着
                last_seen = Instant::now();
                ping_sent = false;

                match msg {
                    Message::Text(text) => {
                        if !handle_text(&hub, &mut session, &tx, text.as_str()) {
                            break;
                        }
                    }
                    // 二进制帧不属于信令协议,忽略但不断连
                    Message::Binary(_) => {
                        send(&tx, &ServerMsg::error(ErrorCode::BadRequest));
                    }
                    Message::Close(_) => break,
                    Message::Ping(_) | Message::Pong(_) => {}
                }
            }
            _ = ticker.tick() => {
                let idle = last_seen.elapsed();
                if idle >= IDLE_DROP_AFTER {
                    tracing::debug!(peer = %session.id, "空闲超时,断开");
                    break;
                }
                if idle >= IDLE_PING_AFTER && !ping_sent {
                    if tx.send(Message::Ping(Default::default())).is_err() {
                        break;
                    }
                    ping_sent = true;
                }
            }
        }
    }

    // 清理:退出房间并广播 peer_left
    if let Some(code) = session.room.take() {
        hub.leave(&code, &session.id);
    }
    drop(tx);
    let _ = writer.await;
    Ok(())
}

/// 处理一条文本帧。返回 `false` 表示应终止连接。
fn handle_text(
    hub: &Arc<Hub>,
    session: &mut Session,
    tx: &tokio::sync::mpsc::UnboundedSender<Message>,
    text: &str,
) -> bool {
    let msg: ClientMsg = match serde_json::from_str(text) {
        Ok(m) => m,
        Err(err) => {
            // 结构非法只回错误,不断连(PROTOCOL.md §1.5)
            tracing::debug!(%err, "无法解析的客户端消息");
            send(tx, &ServerMsg::error(ErrorCode::BadRequest));
            return true;
        }
    };

    match msg {
        ClientMsg::Ping => send(tx, &ServerMsg::Pong),

        ClientMsg::LeaveRoom => {
            leave_current(hub, session);
        }

        ClientMsg::CreateRoom { name, kind } => {
            if !valid_name(&name) {
                send(tx, &ServerMsg::error(ErrorCode::BadRequest));
                return true;
            }
            if !hub.allow_join(session.ip) {
                tracing::warn!(ip = %session.ip, "create_room 被限流");
                send(tx, &ServerMsg::error(ErrorCode::RateLimited));
                return true;
            }
            // 重复 create/join 视为先 leave 再执行
            leave_current(hub, session);

            let peer = session.peer(name, kind);
            match hub.create_room(peer.clone(), tx.clone()) {
                Ok(code) => {
                    session.room = Some(code.clone());
                    send(tx, &joined(hub, &code, peer, Vec::new()));
                }
                Err(err) => {
                    tracing::error!(%err, "创建房间失败");
                    send(tx, &ServerMsg::error(ErrorCode::BadRequest));
                }
            }
        }

        ClientMsg::JoinRoom { room, name, kind } => {
            if !valid_name(&name) {
                send(tx, &ServerMsg::error(ErrorCode::BadRequest));
                return true;
            }
            // 房间码大小写不敏感,统一转大写再查
            let code = room.trim().to_ascii_uppercase();
            if !hub.allow_join(session.ip) {
                tracing::warn!(ip = %session.ip, "join_room 被限流");
                send(tx, &ServerMsg::error(ErrorCode::RateLimited));
                return true;
            }
            leave_current(hub, session);

            let peer = session.peer(name, kind);
            match hub.join_room(&code, peer.clone(), tx.clone()) {
                Ok(peers) => {
                    session.room = Some(code.clone());
                    send(tx, &joined(hub, &code, peer, peers));
                }
                Err(code) => send(tx, &ServerMsg::error(code)),
            }
        }

        ClientMsg::SetMode { mode } => {
            // §8.3.1:该操作没有失败回执。不在房间里就静默忽略。
            let Some(code) = session.room.clone() else {
                tracing::debug!(peer = %session.id, "未在房间内的 set_mode,忽略");
                return true;
            };
            if let Err(err) = hub.set_mode(&code, &session.id, mode) {
                tracing::debug!(?err, "set_mode 未生效");
            }
        }

        ClientMsg::Signal { to, data } => {
            // 大小校验:data 序列化后不得超过 64 KiB(PROTOCOL.md §1.6)
            let size = serde_json::to_vec(&data)
                .map(|v| v.len())
                .unwrap_or(usize::MAX);
            if size > MAX_SIGNAL_BYTES {
                tracing::debug!(size, "signal.data 超限");
                send(tx, &ServerMsg::error(ErrorCode::BadRequest));
                return true;
            }
            let Some(code) = session.room.clone() else {
                // 还没进房间就发 signal
                send(tx, &ServerMsg::error(ErrorCode::PeerNotFound));
                return true;
            };
            if let Err(err) = hub.relay(&code, &session.id, &to, data) {
                send(tx, &ServerMsg::error(err));
            }
        }
    }
    true
}

/// 组装 `joined`:顺带签发本连接的 HTTP 凭据,并带上房间当前的模式与文件列表
/// (PROTOCOL.md §8.3)。房间刚建好/刚加入,拿不到快照属于不可能分支,
/// 此时退化为「direct + 空列表 + 空 token」,客户端会在下一次操作时失败重试。
fn joined(hub: &Arc<Hub>, code: &str, self_peer: Peer, peers: Vec<Peer>) -> ServerMsg {
    let (mode, files, token) = hub
        .session_info(code, &self_peer.id)
        .unwrap_or_else(|| (Default::default(), Vec::new(), String::new()));
    ServerMsg::Joined {
        room: code.to_string(),
        self_peer,
        peers,
        mode,
        files,
        token,
    }
}

/// 退出当前房间(若在房间内)。
fn leave_current(hub: &Arc<Hub>, session: &mut Session) {
    if let Some(code) = session.room.take() {
        tracing::debug!(room = %mask(&code), peer = %session.id, "离开房间");
        hub.leave(&code, &session.id);
    }
}

fn send(tx: &tokio::sync::mpsc::UnboundedSender<Message>, msg: &ServerMsg) {
    let text: Utf8Bytes = msg.to_text().into();
    let _ = tx.send(Message::Text(text));
}

/// `GET /healthz`
pub async fn healthz() -> &'static str {
    "ok"
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use std::net::Ipv4Addr;

    fn addr() -> SocketAddr {
        SocketAddr::from((Ipv4Addr::new(127, 0, 0, 1), 51234))
    }

    /// 没有代理头时取 socket 地址
    #[test]
    fn ip_falls_back_to_socket() {
        let h = HeaderMap::new();
        assert_eq!(client_ip(&h, addr()), IpAddr::V4(Ipv4Addr::LOCALHOST));
    }

    /// 有 X-Forwarded-For 时取最左一段
    #[test]
    fn ip_prefers_forwarded_for() {
        let mut h = HeaderMap::new();
        h.insert(
            "x-forwarded-for",
            HeaderValue::from_static("203.0.113.5, 70.41.3.18"),
        );
        assert_eq!(
            client_ip(&h, addr()),
            "203.0.113.5".parse::<IpAddr>().unwrap()
        );
    }

    /// 代理头畸形时退回 socket 地址,不能因此失败
    #[test]
    fn ip_ignores_garbage_forwarded_for() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", HeaderValue::from_static("unknown"));
        assert_eq!(client_ip(&h, addr()), IpAddr::V4(Ipv4Addr::LOCALHOST));
    }
}
