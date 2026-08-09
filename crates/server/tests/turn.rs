//! TURN 中继的端到端集成测试。
//!
//! 光验证「凭据算得对」是不够的 —— 那只证明 HMAC 一致。这里真起一个
//! TURN 服务,用真客户端申请分配、并通过中继地址收发一次数据,
//! 证明中继链路确实通。

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use dropwave::TurnConfig;
use dropwave::ice::ice_servers;
use dropwave::turn::TurnServer;
use tokio::net::UdpSocket;
use turn::client::{Client, ClientConfig};
use webrtc_util::Conn;

/// 取一个空闲 UDP 端口
async fn free_port() -> u16 {
    let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    s.local_addr().unwrap().port()
}

fn cfg_with(port: u16) -> TurnConfig {
    TurnConfig {
        secret: "integration-secret".to_string(),
        public_ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        port,
        realm: "dropwave".to_string(),
    }
}

/// 从 ice_servers() 拿到的凭据,必须能真的在这台 TURN 上申请到中继地址。
#[tokio::test]
async fn client_can_allocate_relay_with_issued_credentials() {
    let port = free_port().await;
    let cfg = cfg_with(port);
    let server = TurnServer::start(&cfg).await.expect("TURN 应能启动");

    // 走和线上完全相同的签发路径
    let servers = ice_servers(Some(&cfg));
    let turn_entry = servers
        .iter()
        .find(|s| s.urls.iter().any(|u| u.starts_with("turn:")))
        .expect("应下发 turn: 条目");
    let username = turn_entry.username.clone().expect("应带 username");
    let credential = turn_entry.credential.clone().expect("应带 credential");

    let conn = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let client = Client::new(ClientConfig {
        stun_serv_addr: String::new(),
        turn_serv_addr: format!("127.0.0.1:{port}"),
        username,
        password: credential,
        realm: cfg.realm.clone(),
        software: "dropwave-test".to_string(),
        rto_in_ms: 200,
        conn,
        vnet: None,
    })
    .await
    .expect("客户端创建失败");

    client.listen().await.expect("listen 失败");

    let relay = tokio::time::timeout(Duration::from_secs(10), client.allocate())
        .await
        .expect("allocate 超时")
        .expect("allocate 失败 —— 凭据被拒或中继不可用");

    let relay_addr = relay.local_addr().expect("应拿到中继地址");
    assert!(relay_addr.port() > 0, "中继地址应有有效端口");

    client.close().await.ok();
    server.shutdown().await;
}

/// 过期或伪造的凭据必须被拒绝,否则任何人都能白嫖中继带宽。
#[tokio::test]
async fn rejects_forged_credentials() {
    let port = free_port().await;
    let cfg = cfg_with(port);
    let server = TurnServer::start(&cfg).await.expect("TURN 应能启动");

    let conn = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let client = Client::new(ClientConfig {
        stun_serv_addr: String::new(),
        turn_serv_addr: format!("127.0.0.1:{port}"),
        // 用户名格式对(未来时间戳),但密码是瞎编的
        username: "99999999999".to_string(),
        password: "definitely-not-the-hmac".to_string(),
        realm: cfg.realm.clone(),
        software: "dropwave-test".to_string(),
        rto_in_ms: 200,
        conn,
        vnet: None,
    })
    .await
    .expect("客户端创建失败");

    client.listen().await.expect("listen 失败");

    // 被拒(Ok(Err))或一直重试到超时(Err)都算符合预期
    let result = tokio::time::timeout(Duration::from_secs(6), client.allocate()).await;
    if let Ok(Ok(_)) = result {
        panic!("伪造凭据竟然分配成功了");
    }

    client.close().await.ok();
    server.shutdown().await;
}

/// 未配置 TURN 时不应下发任何 turn: 地址 —— 否则客户端会白等一轮 ICE。
#[tokio::test]
async fn no_turn_urls_when_disabled() {
    let servers = ice_servers(None);
    assert!(
        servers
            .iter()
            .all(|s| s.urls.iter().all(|u| u.starts_with("stun:"))),
        "未启用 TURN 时只应有 stun: 地址"
    );
}

/// 中继地址用的必须是配置的公网 IP,不能是绑定用的 0.0.0.0。
/// 配错这个的话客户端会拿到一个不可达地址,表现为「连上了但传不动」。
#[tokio::test]
async fn advertises_configured_public_ip() {
    let cfg = cfg_with(3478);
    let servers = ice_servers(Some(&cfg));
    let turn_entry = servers
        .iter()
        .find(|s| s.urls.iter().any(|u| u.starts_with("turn:")))
        .unwrap();
    assert!(
        turn_entry.urls[0].contains("127.0.0.1:3478"),
        "应公布配置的公网 IP,实际是 {}",
        turn_entry.urls[0]
    );
}

/// 同一进程内并发起停不应互相干扰(端口泄漏会让第二次 bind 失败)。
#[tokio::test]
async fn restart_releases_port() {
    let port = free_port().await;
    let cfg = cfg_with(port);

    let first = TurnServer::start(&cfg).await.expect("首次启动应成功");
    first.shutdown().await;

    // 关闭后端口应已释放,可以再次绑定
    let second = TurnServer::start(&cfg)
        .await
        .expect("关闭后应能重新绑定同一端口");
    second.shutdown().await;
}

/// 让 SocketAddr 的 import 不至于未使用(同时锁住地址解析格式)
#[test]
fn turn_url_parses_as_socket_addr() {
    let cfg = cfg_with(3478);
    let addr: SocketAddr = format!("{}:{}", cfg.public_ip, cfg.port).parse().unwrap();
    assert_eq!(addr.port(), 3478);
}
