//! 上传中转模式集成测试(PROTOCOL.md §8)。
//!
//! 真起一个 axum 服务 + 真落盘,用裸 HTTP/1.1 走上传/下载/删除,
//! 用 WebSocket 验证广播。每个用例一个独立的临时上传目录,互不干扰。

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dropwave::{AppState, Hub, RelayLimits, RelayStore, app};
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

const RECV_TIMEOUT: Duration = Duration::from_secs(5);

// ─────────────────────────── 脚手架 ───────────────────────────

/// 每个用例一个独立目录,避免并行测试互踩。
fn tmp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("dropwave-it-{tag}-{nanos}-{n}"))
}

struct Server {
    addr: SocketAddr,
    hub: Arc<Hub>,
    dir: PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Server {
    /// 目录内的条目数 —— 「磁盘上还剩几个文件」的直接证据。
    fn disk_files(&self) -> usize {
        std::fs::read_dir(&self.dir).map(|d| d.count()).unwrap_or(0)
    }
}

async fn spawn_server(tag: &str, limits: RelayLimits) -> Server {
    let dir = tmp_dir(tag);
    let store = RelayStore::new(&dir, limits);
    // 启动清理:顺带把目录建出来
    store.purge_all().expect("启动清理失败");
    let hub = Arc::new(Hub::with_relay(store));
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .expect("bind 失败");
    let addr = listener.local_addr().unwrap();
    let state = AppState::new(hub.clone(), None);
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app(state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    Server { addr, hub, dir }
}

async fn connect(addr: SocketAddr) -> Ws {
    let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
        .await
        .expect("WebSocket 握手失败");
    ws
}

async fn recv(ws: &mut Ws) -> Value {
    let fut = async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(t))) => {
                    return serde_json::from_str::<Value>(&t).expect("非法 JSON");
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

/// 一直收到指定类型的消息为止(跳过 ice_servers / peer_joined 等噪声)。
async fn recv_t(ws: &mut Ws, t: &str) -> Value {
    for _ in 0..32 {
        let v = recv(ws).await;
        if v["t"] == t {
            return v;
        }
    }
    panic!("没等到 {t}")
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::Text(v.to_string().into()))
        .await
        .expect("发送失败");
}

/// 一个已加入房间的客户端。
struct Client {
    ws: Ws,
    id: String,
    token: String,
}

/// 建房并切到 relay 模式。
async fn host(addr: SocketAddr) -> (String, Client) {
    let mut ws = connect(addr).await;
    send(
        &mut ws,
        json!({"t":"create_room","name":"A","kind":"laptop"}),
    )
    .await;
    let j = recv_t(&mut ws, "joined").await;
    let room = j["room"].as_str().unwrap().to_string();
    let id = j["self"]["id"].as_str().unwrap().to_string();
    let token = j["token"].as_str().unwrap().to_string();
    assert_eq!(token.len(), 32, "token 必须是 32 字符");
    assert_eq!(j["mode"], "direct", "默认模式必须是 direct");
    assert_eq!(j["files"], json!([]));

    send(&mut ws, json!({"t":"set_mode","mode":"relay"})).await;
    let m = recv_t(&mut ws, "mode_changed").await;
    assert_eq!(m["mode"], "relay");
    assert_eq!(m["by"], id, "mode_changed 必须也发给切换者本人");
    (room, Client { ws, id, token })
}

async fn join(addr: SocketAddr, room: &str) -> Client {
    let mut ws = connect(addr).await;
    send(
        &mut ws,
        json!({"t":"join_room","room":room,"name":"B","kind":"phone"}),
    )
    .await;
    let j = recv_t(&mut ws, "joined").await;
    let id = j["self"]["id"].as_str().unwrap().to_string();
    let token = j["token"].as_str().unwrap().to_string();
    Client { ws, id, token }
}

// ─────────────────────────── 裸 HTTP 客户端 ───────────────────────────

struct Resp {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Resp {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("响应体不是 JSON")
    }
}

/// 极简 HTTP/1.1 客户端。写与读**并发**进行 —— 服务器可能在读完请求体之前
/// 就回 413 并关连接,顺序「写完再读」会死锁。
///
/// 用 `tokio::io::split` 而不是 `TcpStream::into_split`:后者的写半边在 drop
/// 时会 shutdown 写方向,本地实测会让响应读不到。
async fn http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, String)],
    body: Vec<u8>,
) -> Resp {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut rd, mut wr) = tokio::io::split(stream);

    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\n");
    head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");

    let writer = tokio::spawn(async move {
        let _ = wr.write_all(head.as_bytes()).await;
        let _ = wr.write_all(&body).await;
        let _ = wr.flush().await;
    });

    let mut buf = Vec::new();
    let read = tokio::time::timeout(RECV_TIMEOUT, rd.read_to_end(&mut buf)).await;
    let _ = writer.await;
    read.expect("读响应超时").expect("读响应失败");

    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("响应没有头体分隔");
    let head = String::from_utf8_lossy(&buf[..split]).into_owned();
    let body = buf[split + 4..].to_vec();

    let mut lines = head.split("\r\n");
    let status: u16 = lines
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let headers = lines
        .filter_map(|l| l.split_once(": "))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    Resp {
        status,
        headers,
        body,
    }
}

async fn upload(addr: SocketAddr, room: &str, token: &str, name: &str, data: Vec<u8>) -> Resp {
    http(
        addr,
        "POST",
        &format!("/api/rooms/{room}/files"),
        &[
            ("X-Dropwave-Token", token.to_string()),
            ("X-Dropwave-Filename", name.to_string()),
            ("X-Dropwave-Mime", "application/octet-stream".to_string()),
        ],
        data,
    )
    .await
}

async fn download(
    addr: SocketAddr,
    room: &str,
    id: &str,
    token: &str,
    range: Option<&str>,
) -> Resp {
    let extra: Vec<(&str, String)> = match range {
        Some(r) => vec![("Range", r.to_string())],
        None => vec![],
    };
    http(
        addr,
        "GET",
        &format!("/api/rooms/{room}/files/{id}?token={token}"),
        &extra,
        Vec::new(),
    )
    .await
}

/// 确定性伪随机数据 —— 比全 0 更能暴露乱序/错位问题。
fn payload(len: usize, seed: u64) -> Vec<u8> {
    let mut x = seed | 1;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 24) as u8
        })
        .collect()
}

fn digest(bytes: &[u8]) -> u64 {
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    h.finish()
}

fn small_limits(max_file: u64, max_room: u64, max_total: u64) -> RelayLimits {
    RelayLimits {
        max_file,
        max_room,
        max_total,
    }
}

// ─────────────────────────── 用例 ───────────────────────────

/// 上传 → 广播 relay_file_added(含上传者本人)→ 另一个 peer 下载,字节完全一致
#[tokio::test]
async fn upload_broadcast_download_roundtrip() {
    let srv = spawn_server("roundtrip", RelayLimits::default()).await;
    let (room, mut a) = host(srv.addr).await;
    let mut b = join(srv.addr, &room).await;

    let data = payload(1_048_576 + 1234, 0xC0FFEE);
    let want = digest(&data);

    let resp = upload(
        srv.addr,
        &room,
        &a.token,
        "%E6%8A%A5%E5%91%8A.bin",
        data.clone(),
    )
    .await;
    assert_eq!(resp.status, 200, "上传应成功: {}", resp.status);
    let id = resp.json()["id"].as_str().unwrap().to_string();
    assert_eq!(resp.json()["size"], data.len());
    // 文件名解码后回显
    assert_eq!(resp.json()["name"], "报告.bin");

    // 上传者自己也要收到广播(§8.3 广播范围)
    let ev = recv_t(&mut a.ws, "relay_file_added").await;
    assert_eq!(ev["file"]["id"], id);
    assert_eq!(ev["file"]["from"], a.id);
    assert_eq!(ev["file"]["name"], "报告.bin");
    assert_eq!(ev["file"]["size"], data.len());
    assert!(ev["file"]["at"].as_u64().unwrap() > 0);

    let ev = recv_t(&mut b.ws, "relay_file_added").await;
    assert_eq!(ev["file"]["id"], id);

    // B 用自己的 token 下载
    let got = download(srv.addr, &room, &id, &b.token, None).await;
    assert_eq!(got.status, 200);
    assert_eq!(
        got.header("content-length").unwrap(),
        data.len().to_string()
    );
    assert_eq!(got.header("accept-ranges"), Some("bytes"));
    assert_eq!(
        got.header("content-disposition").unwrap(),
        "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.bin"
    );
    assert_eq!(got.body.len(), data.len(), "长度不一致");
    assert_eq!(digest(&got.body), want, "字节内容不一致(hash 不符)");

    // 后加入者能在 joined 里看到既有文件
    let c = join(srv.addr, &room).await;
    let files = srv.hub.files(&room);
    assert_eq!(files.len(), 1);
    let got = download(srv.addr, &room, &id, &c.token, None).await;
    assert_eq!(got.status, 200);
    assert_eq!(digest(&got.body), want);
}

/// 房间销毁(最后一人离开)后文件真的从磁盘消失
#[tokio::test]
async fn room_destroy_wipes_disk() {
    let srv = spawn_server("destroy", RelayLimits::default()).await;
    let (room, a) = host(srv.addr).await;
    let b = join(srv.addr, &room).await;

    let r = upload(srv.addr, &room, &a.token, "x.bin", payload(4096, 7)).await;
    assert_eq!(r.status, 200);
    let id = r.json()["id"].as_str().unwrap().to_string();
    assert!(Path::new(&srv.dir).join(&id).exists(), "文件应已落盘");
    assert_eq!(srv.disk_files(), 1);
    assert_eq!(srv.hub.relay_store().usage(None), 4096);

    // 两人都断开 → 房间销毁
    let a_token = a.token.clone();
    drop(a);
    drop(b);
    for _ in 0..100 {
        if srv.hub.room_count() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(srv.hub.room_count(), 0, "房间应已销毁");
    assert!(
        !Path::new(&srv.dir).join(&id).exists(),
        "房间销毁后磁盘上不能有残留"
    );
    assert_eq!(srv.disk_files(), 0, "上传目录应为空");
    assert_eq!(srv.hub.relay_store().usage(None), 0, "配额也要清账");

    // 连接断开后 token 立即失效
    let r = download(srv.addr, &room, &id, &a_token, None).await;
    assert_eq!(r.status, 403);
}

/// TTL 到期销毁房间同样要删文件
#[tokio::test]
async fn ttl_sweep_wipes_disk() {
    let srv = spawn_server("ttl", RelayLimits::default()).await;
    let (room, a) = host(srv.addr).await;
    let r = upload(srv.addr, &room, &a.token, "x.bin", payload(2048, 11)).await;
    assert_eq!(r.status, 200);
    assert_eq!(srv.disk_files(), 1);

    // 直接把时间推到 TTL 之后
    let future = std::time::Instant::now() + Duration::from_secs(16 * 60);
    assert_eq!(srv.hub.sweep_at(future), 1);
    assert_eq!(srv.disk_files(), 0, "TTL 回收也必须删盘上的文件");
    assert_eq!(srv.hub.relay_store().usage(None), 0);
}

/// 超单文件配额:预检直接 413
#[tokio::test]
async fn quota_file_precheck() {
    let srv = spawn_server("qfile", small_limits(1024, 1 << 20, 1 << 20)).await;
    let (room, a) = host(srv.addr).await;

    let r = upload(srv.addr, &room, &a.token, "big.bin", payload(4096, 3)).await;
    assert_eq!(r.status, 413);
    assert_eq!(r.json()["code"], "quota_exceeded");
    assert!(
        r.json()["message"].as_str().unwrap().contains("per-file"),
        "响应体要说明是哪一项超了: {}",
        r.json()
    );
    assert_eq!(srv.disk_files(), 0, "被拒的上传不能留下任何文件");
}

/// 上传途中超房间配额:立即中断、返回 413,且半截文件已被删除
#[tokio::test]
async fn quota_room_aborts_midstream_and_cleans_up() {
    // 单文件上限很大,房间上限 1 MiB —— 第二次上传会在写到一半时撞线
    let srv = spawn_server("qroom", small_limits(64 << 20, 1 << 20, 64 << 20)).await;
    let (room, a) = host(srv.addr).await;

    let first = payload(600 * 1024, 21);
    let r = upload(srv.addr, &room, &a.token, "a.bin", first.clone()).await;
    assert_eq!(r.status, 200);
    assert_eq!(srv.disk_files(), 1);

    // 第二个 600 KiB 能通过 Content-Length 预检(< 1 MiB),但写到 ~424 KiB 时撞房间上限
    let r = upload(srv.addr, &room, &a.token, "b.bin", payload(600 * 1024, 22)).await;
    assert_eq!(r.status, 413, "撞房间配额应 413");
    assert_eq!(r.json()["code"], "quota_exceeded");
    assert!(r.json()["message"].as_str().unwrap().contains("per-room"));

    assert_eq!(srv.disk_files(), 1, "半截文件必须已被删除,只剩第一个");
    assert_eq!(
        srv.hub.relay_store().usage(Some(&room)),
        first.len() as u64,
        "中断的上传必须把预留的配额还回去"
    );
    assert_eq!(srv.hub.files(&room).len(), 1, "半截文件不能进文件列表");
}

/// 上传途中超全局配额同样中断并清理
#[tokio::test]
async fn quota_total_aborts_midstream() {
    let srv = spawn_server("qtotal", small_limits(64 << 20, 64 << 20, 1 << 20)).await;
    let (room, a) = host(srv.addr).await;

    assert_eq!(
        upload(srv.addr, &room, &a.token, "a.bin", payload(600 * 1024, 31))
            .await
            .status,
        200
    );
    let r = upload(srv.addr, &room, &a.token, "b.bin", payload(600 * 1024, 32)).await;
    assert_eq!(r.status, 413);
    assert!(r.json()["message"].as_str().unwrap().contains("total"));
    assert_eq!(srv.disk_files(), 1);
}

/// 错误 token / 别的房间的 token / 缺 token → 403
#[tokio::test]
async fn token_auth() {
    let srv = spawn_server("token", RelayLimits::default()).await;
    let (room1, a) = host(srv.addr).await;
    let (room2, other) = host(srv.addr).await;

    let r = upload(srv.addr, &room1, &a.token, "ok.bin", payload(512, 5)).await;
    assert_eq!(r.status, 200);
    let id = r.json()["id"].as_str().unwrap().to_string();

    // 伪造 token
    let r = upload(srv.addr, &room1, &"z".repeat(32), "x", payload(16, 1)).await;
    assert_eq!(r.status, 403);
    assert_eq!(r.json()["code"], "forbidden");

    // 别的房间的合法 token
    let r = upload(srv.addr, &room1, &other.token, "x", payload(16, 1)).await;
    assert_eq!(r.status, 403);
    let r = download(srv.addr, &room1, &id, &other.token, None).await;
    assert_eq!(r.status, 403, "跨房间下载必须 403");
    let r = http(
        srv.addr,
        "DELETE",
        &format!("/api/rooms/{room1}/files/{id}"),
        &[("X-Dropwave-Token", other.token.clone())],
        Vec::new(),
    )
    .await;
    assert_eq!(r.status, 403);

    // 缺 token
    let r = http(
        srv.addr,
        "GET",
        &format!("/api/rooms/{room1}/files/{id}"),
        &[],
        Vec::new(),
    )
    .await;
    assert_eq!(r.status, 403);

    // 该房间的 token 在自己房间里当然可用
    assert_eq!(
        download(srv.addr, &room2, &id, &other.token, None)
            .await
            .status,
        404,
        "文件不属于 room2"
    );
    assert_eq!(srv.disk_files(), 1, "全部失败路径都不能留下文件");
}

/// 非上传者删除 → 403;上传者删除 → 200 并广播 relay_file_removed 给全体
#[tokio::test]
async fn only_uploader_may_delete() {
    let srv = spawn_server("delete", RelayLimits::default()).await;
    let (room, mut a) = host(srv.addr).await;
    let mut b = join(srv.addr, &room).await;

    let r = upload(srv.addr, &room, &a.token, "a.bin", payload(1024, 9)).await;
    let id = r.json()["id"].as_str().unwrap().to_string();
    recv_t(&mut a.ws, "relay_file_added").await;
    recv_t(&mut b.ws, "relay_file_added").await;

    // B 不是上传者
    let r = http(
        srv.addr,
        "DELETE",
        &format!("/api/rooms/{room}/files/{id}"),
        &[("X-Dropwave-Token", b.token.clone())],
        Vec::new(),
    )
    .await;
    assert_eq!(r.status, 403);
    assert_eq!(r.json()["code"], "forbidden");
    assert_eq!(srv.disk_files(), 1, "越权删除不能真的删掉文件");

    // A 是上传者
    let r = http(
        srv.addr,
        "DELETE",
        &format!("/api/rooms/{room}/files/{id}"),
        &[("X-Dropwave-Token", a.token.clone())],
        Vec::new(),
    )
    .await;
    assert_eq!(r.status, 200);
    assert_eq!(srv.disk_files(), 0, "上传者删除必须真的落盘删除");
    assert_eq!(srv.hub.relay_store().usage(Some(&room)), 0);

    for ws in [&mut a.ws, &mut b.ws] {
        let ev = recv_t(ws, "relay_file_removed").await;
        assert_eq!(ev["id"], id);
        assert_eq!(ev["by"], a.id, "by 必须是执行删除的人");
    }

    // 已删除的文件再下载 → 404
    assert_eq!(
        download(srv.addr, &room, &id, &a.token, None).await.status,
        404
    );
}

/// Range 请求返回正确的分片
#[tokio::test]
async fn range_requests() {
    let srv = spawn_server("range", RelayLimits::default()).await;
    let (room, a) = host(srv.addr).await;

    let data = payload(10_000, 0xBEEF);
    let r = upload(srv.addr, &room, &a.token, "r.bin", data.clone()).await;
    let id = r.json()["id"].as_str().unwrap().to_string();

    // 中间一段
    let got = download(srv.addr, &room, &id, &a.token, Some("bytes=100-199")).await;
    assert_eq!(got.status, 206);
    assert_eq!(got.header("content-length").unwrap(), "100");
    assert_eq!(got.header("content-range").unwrap(), "bytes 100-199/10000");
    assert_eq!(got.body, data[100..200], "分片内容错位");

    // 开区间尾部(断点续传的典型形态)
    let got = download(srv.addr, &room, &id, &a.token, Some("bytes=9990-")).await;
    assert_eq!(got.status, 206);
    assert_eq!(
        got.header("content-range").unwrap(),
        "bytes 9990-9999/10000"
    );
    assert_eq!(got.body, data[9990..]);

    // 后缀区间
    let got = download(srv.addr, &room, &id, &a.token, Some("bytes=-10")).await;
    assert_eq!(got.status, 206);
    assert_eq!(got.body, data[9990..]);

    // 不可满足 → 416
    let got = download(srv.addr, &room, &id, &a.token, Some("bytes=99999-")).await;
    assert_eq!(got.status, 416);
    assert_eq!(got.header("content-range").unwrap(), "bytes */10000");

    // 语法不认识 → 忽略 Range,当作整文件
    let got = download(srv.addr, &room, &id, &a.token, Some("pages=1-2")).await;
    assert_eq!(got.status, 200);
    assert_eq!(got.body.len(), data.len());
}

/// 进程启动时清空整个上传目录(§8.7 第 3 条)
#[tokio::test]
async fn startup_purge_removes_orphans() {
    let dir = tmp_dir("orphan");
    std::fs::create_dir_all(&dir).unwrap();
    // 模拟上次进程崩溃留下的孤儿
    std::fs::write(dir.join("a".repeat(32)), payload(1024, 1)).unwrap();
    std::fs::write(dir.join("b".repeat(32)), payload(2048, 2)).unwrap();
    std::fs::create_dir_all(dir.join("stale-subdir")).unwrap();
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 3);

    // 新进程起来:构造 store 时不动磁盘,purge_all 才清
    let store = RelayStore::new(&dir, RelayLimits::default());
    assert_eq!(
        std::fs::read_dir(&dir).unwrap().count(),
        3,
        "构造时不该动盘"
    );
    assert_eq!(store.purge_all().unwrap(), 3);
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "孤儿必须清空");

    // 清理完照常能用
    let hub = Arc::new(Hub::with_relay(store));
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let state = AppState::new(hub, None);
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app(state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    let (room, a) = host(addr).await;
    assert_eq!(
        upload(addr, &room, &a.token, "x", payload(64, 4))
            .await
            .status,
        200
    );
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 房间不在 relay 模式时上传 → 409;切回 direct 会删光已上传的文件
#[tokio::test]
async fn mode_gates_upload_and_clears_files() {
    let srv = spawn_server("mode", RelayLimits::default()).await;

    // 默认 direct:上传直接 409
    let mut ws = connect(srv.addr).await;
    send(
        &mut ws,
        json!({"t":"create_room","name":"A","kind":"laptop"}),
    )
    .await;
    let j = recv_t(&mut ws, "joined").await;
    let room = j["room"].as_str().unwrap().to_string();
    let token = j["token"].as_str().unwrap().to_string();
    let r = upload(srv.addr, &room, &token, "x", payload(64, 6)).await;
    assert_eq!(r.status, 409, "非 relay 模式上传必须 409");
    assert_eq!(srv.disk_files(), 0);

    // 切到 relay 后可以上传
    send(&mut ws, json!({"t":"set_mode","mode":"relay"})).await;
    recv_t(&mut ws, "mode_changed").await;
    let r = upload(srv.addr, &room, &token, "x.bin", payload(4096, 8)).await;
    assert_eq!(r.status, 200);
    let id = r.json()["id"].as_str().unwrap().to_string();
    recv_t(&mut ws, "relay_file_added").await;
    assert_eq!(srv.disk_files(), 1);

    // 切回 direct:文件全删,并广播 relay_file_removed(§8.2 不做跨模式续传)
    send(&mut ws, json!({"t":"set_mode","mode":"direct"})).await;
    let m = recv_t(&mut ws, "mode_changed").await;
    assert_eq!(m["mode"], "direct");
    let ev = recv_t(&mut ws, "relay_file_removed").await;
    assert_eq!(ev["id"], id);
    assert_eq!(srv.disk_files(), 0, "切模式必须删光已上传的文件");
    assert_eq!(srv.hub.relay_store().usage(None), 0);
    assert!(srv.hub.files(&room).is_empty());

    // 切到已是的模式 → 无操作、不广播(§8.3.1)
    send(&mut ws, json!({"t":"set_mode","mode":"direct"})).await;
    send(&mut ws, json!({"t":"ping"})).await;
    assert_eq!(recv(&mut ws).await["t"], "pong", "重复 set_mode 不应有广播");
}

/// 路径穿越:非法 id 一律 404,绝不落到目录之外
#[tokio::test]
async fn rejects_bad_file_ids() {
    let srv = spawn_server("traversal", RelayLimits::default()).await;
    let (room, a) = host(srv.addr).await;

    for bad in ["..", "%2e%2e%2fetc%2fpasswd", "zzzz", &"a".repeat(31)] {
        let r = download(srv.addr, &room, bad, &a.token, None).await;
        assert_eq!(r.status, 404, "非法 id 应 404: {bad}");
    }

    // 文件名里带路径分隔符也不能影响落盘位置
    let r = upload(
        srv.addr,
        &room,
        &a.token,
        "..%2F..%2Fetc%2Fpasswd",
        payload(32, 2),
    )
    .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["name"], ".._.._etc_passwd");
    assert_eq!(srv.disk_files(), 1, "文件必须落在上传目录里,且只有一个");
    let id = r.json()["id"].as_str().unwrap().to_string();
    assert_eq!(id.len(), 32);
    assert!(srv.dir.join(&id).exists());
}
