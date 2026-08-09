//! 信令层集成测试(冒烟)。
//!
//! 在随机端口上真起一个 axum 服务,用 tokio-tungstenite 模拟两个浏览器客户端,
//! 跑通 `create_room → join_room → 双向 signal → 断开广播 peer_left` 的完整链路。
//! 不依赖任何外部工具。

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use dropwave::{AppState, Hub, app};
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// 单条消息的等待上限。超时即判定失败,避免测试挂死。
const RECV_TIMEOUT: Duration = Duration::from_secs(5);

/// 启动一个测试服务器,返回其地址。
async fn spawn_server() -> SocketAddr {
    let hub = Arc::new(Hub::new());
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .expect("bind 失败");
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app(AppState::new(hub, None)).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    addr
}

async fn connect(addr: SocketAddr) -> Ws {
    let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
        .await
        .expect("WebSocket 握手失败");
    ws
}

/// 收下一条 JSON 文本帧(自动跳过 ping/pong 等控制帧)。
async fn recv(ws: &mut Ws) -> Value {
    let fut = async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(t))) => {
                    return serde_json::from_str::<Value>(&t).expect("服务器发来非法 JSON");
                }
                Some(Ok(_)) => continue,
                Some(Err(e)) => panic!("WebSocket 错误: {e}"),
                None => panic!("连接已关闭,但仍在等待消息"),
            }
        }
    };
    tokio::time::timeout(RECV_TIMEOUT, fut)
        .await
        .expect("等待消息超时")
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::Text(v.to_string().into()))
        .await
        .expect("发送失败");
}

/// 连接建立后服务器必须立刻下发一次 ice_servers。
async fn expect_ice(ws: &mut Ws) {
    let v = recv(ws).await;
    assert_eq!(v["t"], "ice_servers", "首帧必须是 ice_servers: {v}");
    let servers = v["servers"].as_array().expect("servers 应为数组");
    assert!(!servers.is_empty());
    assert!(
        servers[0]["urls"].as_array().unwrap()[0]
            .as_str()
            .unwrap()
            .starts_with("stun:")
    );
}

/// 完整冒烟:建房 → 加入 → presence → 双向 signal → 断开 → peer_left
#[tokio::test]
async fn smoke_two_clients() {
    let addr = spawn_server().await;

    // ── A 建房 ──
    let mut a = connect(addr).await;
    expect_ice(&mut a).await;
    send(
        &mut a,
        json!({"t":"create_room","name":"Otter","kind":"laptop"}),
    )
    .await;

    let joined_a = recv(&mut a).await;
    assert_eq!(joined_a["t"], "joined");
    let room = joined_a["room"].as_str().unwrap().to_string();
    assert_eq!(room.len(), 6, "房间码应为 6 位: {room}");
    assert!(
        room.chars()
            .all(|c| "23456789ABCDEFGHJKLMNPQRSTUVWXYZ".contains(c)),
        "房间码含非法字符: {room}"
    );
    // `self` 字段必须是这个名字,而不是 self_peer
    let a_id = joined_a["self"]["id"].as_str().unwrap().to_string();
    assert_eq!(a_id.len(), 32, "PeerId 应为 32 hex: {a_id}");
    assert_eq!(joined_a["self"]["kind"], "laptop");
    assert!(joined_a["peers"].as_array().unwrap().is_empty());

    // ── B 加入 ──
    let mut b = connect(addr).await;
    expect_ice(&mut b).await;
    send(
        &mut b,
        json!({"t":"join_room","room":room,"name":"Badger","kind":"phone"}),
    )
    .await;

    let joined_b = recv(&mut b).await;
    assert_eq!(joined_b["t"], "joined");
    assert_eq!(joined_b["room"], room);
    let b_id = joined_b["self"]["id"].as_str().unwrap().to_string();
    let peers = joined_b["peers"].as_array().unwrap();
    assert_eq!(peers.len(), 1, "B 应看到 A");
    assert_eq!(peers[0]["id"], a_id);
    assert_eq!(peers[0]["name"], "Otter");

    // A 收到 peer_joined
    let ev = recv(&mut a).await;
    assert_eq!(ev["t"], "peer_joined");
    assert_eq!(ev["peer"]["id"], b_id);
    assert_eq!(ev["peer"]["kind"], "phone");

    // ── A → B signal ──
    send(
        &mut a,
        json!({"t":"signal","to":b_id,"data":{"kind":"hello","polite":true}}),
    )
    .await;
    let sig = recv(&mut b).await;
    assert_eq!(sig["t"], "signal");
    assert_eq!(sig["from"], a_id);
    assert_eq!(sig["data"], json!({"kind":"hello","polite":true}));

    // ── B → A signal(反向)──
    send(
        &mut b,
        json!({"t":"signal","to":a_id,"data":{"kind":"candidate","candidate":null}}),
    )
    .await;
    let sig = recv(&mut a).await;
    assert_eq!(sig["t"], "signal");
    assert_eq!(sig["from"], b_id);
    assert_eq!(sig["data"], json!({"kind":"candidate","candidate":null}));

    // ── ping / pong ──
    send(&mut a, json!({"t":"ping"})).await;
    assert_eq!(recv(&mut a).await["t"], "pong");

    // ── B 断开,A 应收到 peer_left ──
    drop(b);
    let ev = recv(&mut a).await;
    assert_eq!(ev["t"], "peer_left");
    assert_eq!(ev["id"], b_id);
}

/// 错误路径:未知房间、非法 JSON、目标 peer 不存在、data 超限
#[tokio::test]
async fn error_paths() {
    let addr = spawn_server().await;
    let mut c = connect(addr).await;
    expect_ice(&mut c).await;

    // 未知房间
    send(
        &mut c,
        json!({"t":"join_room","room":"ZZZZZZ","name":"X","kind":"desktop"}),
    )
    .await;
    let v = recv(&mut c).await;
    assert_eq!(v["t"], "error");
    assert_eq!(v["code"], "room_not_found");

    // 非法 JSON:回错误但不断连
    c.send(Message::Text("{ not json".into())).await.unwrap();
    let v = recv(&mut c).await;
    assert_eq!(v["code"], "bad_request");

    // 未知判别式
    send(&mut c, json!({"t":"teleport"})).await;
    assert_eq!(recv(&mut c).await["code"], "bad_request");

    // 名字超长
    send(
        &mut c,
        json!({"t":"create_room","name":"x".repeat(33),"kind":"desktop"}),
    )
    .await;
    assert_eq!(recv(&mut c).await["code"], "bad_request");

    // 正常建房后,signal 指向不存在的 peer
    send(
        &mut c,
        json!({"t":"create_room","name":"Otter","kind":"desktop"}),
    )
    .await;
    assert_eq!(recv(&mut c).await["t"], "joined");

    send(
        &mut c,
        json!({"t":"signal","to":"deadbeef","data":{"kind":"hello","polite":false}}),
    )
    .await;
    assert_eq!(recv(&mut c).await["code"], "peer_not_found");

    // data 超过 64 KiB
    let big = "A".repeat(70 * 1024);
    send(
        &mut c,
        json!({"t":"signal","to":"deadbeef","data":{"blob":big}}),
    )
    .await;
    assert_eq!(recv(&mut c).await["code"], "bad_request");

    // 连接仍然可用
    send(&mut c, json!({"t":"ping"})).await;
    assert_eq!(recv(&mut c).await["t"], "pong");
}

/// 房间人数上限 8:第 9 个客户端被拒
#[tokio::test]
async fn room_capacity_over_ws() {
    let addr = spawn_server().await;
    let mut host = connect(addr).await;
    expect_ice(&mut host).await;
    send(
        &mut host,
        json!({"t":"create_room","name":"host","kind":"desktop"}),
    )
    .await;
    let room = recv(&mut host).await["room"].as_str().unwrap().to_string();

    let mut clients = Vec::new();
    for i in 1..8 {
        let mut c = connect(addr).await;
        expect_ice(&mut c).await;
        send(
            &mut c,
            json!({"t":"join_room","room":room,"name":format!("p{i}"),"kind":"phone"}),
        )
        .await;
        assert_eq!(recv(&mut c).await["t"], "joined", "第 {i} 个应能加入");
        clients.push(c);
    }

    let mut extra = connect(addr).await;
    expect_ice(&mut extra).await;
    send(
        &mut extra,
        json!({"t":"join_room","room":room,"name":"late","kind":"tablet"}),
    )
    .await;
    let v = recv(&mut extra).await;
    assert_eq!(v["t"], "error");
    assert_eq!(v["code"], "room_full");
}

/// 重复 create/join 视为先 leave:老房间应收到 peer_left
#[tokio::test]
async fn rejoin_leaves_previous_room() {
    let addr = spawn_server().await;

    let mut a = connect(addr).await;
    expect_ice(&mut a).await;
    send(
        &mut a,
        json!({"t":"create_room","name":"A","kind":"desktop"}),
    )
    .await;
    let room = recv(&mut a).await["room"].as_str().unwrap().to_string();

    let mut b = connect(addr).await;
    expect_ice(&mut b).await;
    send(
        &mut b,
        json!({"t":"join_room","room":room,"name":"B","kind":"phone"}),
    )
    .await;
    let b_id = recv(&mut b).await["self"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(recv(&mut a).await["t"], "peer_joined");

    // B 直接再建一个房间 —— 应先离开原房间
    send(&mut b, json!({"t":"create_room","name":"B","kind":"phone"})).await;
    let ev = recv(&mut a).await;
    assert_eq!(ev["t"], "peer_left");
    assert_eq!(ev["id"], b_id);

    let joined = recv(&mut b).await;
    assert_eq!(joined["t"], "joined");
    assert_ne!(joined["room"], Value::String(room), "应是新房间");
    // peer id 在同一连接上保持不变
    assert_eq!(joined["self"]["id"], b_id);
}

/// leave_room 后原房间成员收到 peer_left,且连接仍可复用
#[tokio::test]
async fn explicit_leave() {
    let addr = spawn_server().await;

    let mut a = connect(addr).await;
    expect_ice(&mut a).await;
    send(
        &mut a,
        json!({"t":"create_room","name":"A","kind":"desktop"}),
    )
    .await;
    let room = recv(&mut a).await["room"].as_str().unwrap().to_string();

    let mut b = connect(addr).await;
    expect_ice(&mut b).await;
    send(
        &mut b,
        json!({"t":"join_room","room":room,"name":"B","kind":"phone"}),
    )
    .await;
    let b_id = recv(&mut b).await["self"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(recv(&mut a).await["t"], "peer_joined");

    send(&mut b, json!({"t":"leave_room"})).await;
    let ev = recv(&mut a).await;
    assert_eq!(ev["t"], "peer_left");
    assert_eq!(ev["id"], b_id);

    // 离开房间后再发 signal 应回 peer_not_found,而不是断连
    send(
        &mut b,
        json!({"t":"signal","to":"whoever","data":{"kind":"hello","polite":true}}),
    )
    .await;
    assert_eq!(recv(&mut b).await["code"], "peer_not_found");
}

/// 加入速率限制:同一 IP 在窗口内超过 20 次即被限流
#[tokio::test]
async fn rate_limited_over_ws() {
    let addr = spawn_server().await;
    let mut c = connect(addr).await;
    expect_ice(&mut c).await;

    // 前 20 次放行(每次都是新房间,建完立刻被下一次 create 顶掉)
    for i in 0..20 {
        send(
            &mut c,
            json!({"t":"create_room","name":"spam","kind":"desktop"}),
        )
        .await;
        assert_eq!(recv(&mut c).await["t"], "joined", "第 {i} 次应放行");
    }
    send(
        &mut c,
        json!({"t":"create_room","name":"spam","kind":"desktop"}),
    )
    .await;
    let v = recv(&mut c).await;
    assert_eq!(v["t"], "error");
    assert_eq!(v["code"], "rate_limited");
}

/// HTTP 路由:/healthz 返回 200 "ok",未知路径回落 SPA
#[tokio::test]
async fn http_routes() {
    let addr = spawn_server().await;

    let body = plain_get(addr, "/healthz").await;
    assert!(body.starts_with("HTTP/1.1 200"), "{body}");
    assert!(body.ends_with("ok"), "{body}");

    let body = plain_get(addr, "/room/A2B3C4").await;
    assert!(body.starts_with("HTTP/1.1 200"), "SPA fallback 应为 200");
    assert!(body.contains("text/html"), "{body}");
    assert!(body.contains("no-cache"), "index.html 应为 no-cache");
}

/// 极简 HTTP/1.1 GET,避免为测试再引入一个 HTTP 客户端依赖。
async fn plain_get(addr: SocketAddr, path: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(
        format!("GET {path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n").as_bytes(),
    )
    .await
    .unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    String::from_utf8_lossy(&buf).into_owned()
}
