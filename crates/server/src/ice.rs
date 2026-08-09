//! ICE 服务器配置与短时效 TURN 凭据签发。

use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::turn::TurnConfig;

/// 凭据有效期。给足够长的窗口(用户可能开着页面很久才开始传),
/// 但不至于长到泄露一次就能长期白嫖中继带宽。
const CREDENTIAL_TTL: Duration = Duration::from_secs(12 * 60 * 60);

/// 对应 PROTOCOL.md §1.4 的 `RTCIceServer`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IceServer {
    /// TS 侧类型是 `string | string[]`,这里统一用数组形式下发。
    pub urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

/// 公共 STUN。即使启用了 TURN 也要发 —— ICE 会优先用它做直连,
/// 直连成功就完全不碰中继,不花服务器一分带宽。
fn stun_servers() -> IceServer {
    IceServer {
        urls: vec![
            "stun:stun.l.google.com:19302".to_string(),
            "stun:stun.cloudflare.com:3478".to_string(),
        ],
        username: None,
        credential: None,
    }
}

/// 下发给客户端的 ICE 服务器列表。
///
/// 未配置 TURN 时只返回 STUN,客户端照常工作(只是严格 NAT 下会失败)。
pub fn ice_servers(turn: Option<&TurnConfig>) -> Vec<IceServer> {
    let mut out = vec![stun_servers()];

    if let Some(cfg) = turn {
        // 与 TURN 服务端共用 crate 的同一组函数,保证签发/校验口径一致
        match turn::auth::generate_long_term_credentials(&cfg.secret, CREDENTIAL_TTL) {
            Ok((username, credential)) => {
                out.push(IceServer {
                    urls: vec![format!("turn:{}:{}?transport=udp", cfg.public_ip, cfg.port)],
                    username: Some(username),
                    credential: Some(credential),
                });
            }
            Err(err) => {
                // 签发失败不应该让整个连接失败,降级成只有 STUN
                tracing::error!(error = %err, "TURN 凭据签发失败,本次只下发 STUN");
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    fn test_cfg() -> TurnConfig {
        TurnConfig {
            secret: "test-secret".to_string(),
            public_ip: IpAddr::V4(Ipv4Addr::new(203, 0, 113, 7)),
            port: 3478,
            realm: "dropwave".to_string(),
        }
    }

    #[test]
    /// 无凭据时不应序列化 username / credential 字段
    fn omits_empty_credentials() {
        let json = serde_json::to_value(&ice_servers(None)[0]).unwrap();
        assert!(json.get("username").is_none());
        assert!(json.get("credential").is_none());
        assert_eq!(json["urls"].as_array().unwrap().len(), 2);
    }

    #[test]
    /// 未配置 TURN 时只有一条 STUN 记录
    fn stun_only_without_turn() {
        assert_eq!(ice_servers(None).len(), 1);
    }

    #[test]
    /// 配置 TURN 后追加一条带凭据的记录,且 STUN 仍在最前(直连优先)
    fn appends_turn_with_credentials() {
        let cfg = test_cfg();
        let servers = ice_servers(Some(&cfg));
        assert_eq!(servers.len(), 2);
        assert!(servers[0].urls[0].starts_with("stun:"));

        let t = &servers[1];
        assert!(t.urls[0].starts_with("turn:203.0.113.7:3478"));
        assert!(t.username.is_some());
        assert!(t.credential.is_some());
    }

    #[test]
    /// 签发的凭据必须能被 TURN 服务端的校验逻辑接受
    fn issued_credentials_validate_server_side() {
        use turn::auth::{AuthHandler, LongTermAuthHandler, generate_auth_key};

        let cfg = test_cfg();
        let servers = ice_servers(Some(&cfg));
        let t = &servers[1];
        let username = t.username.as_ref().unwrap();
        let credential = t.credential.as_ref().unwrap();

        let handler = LongTermAuthHandler::new(cfg.secret.clone());
        let addr = "127.0.0.1:1234".parse().unwrap();
        let key = handler
            .auth_handle(username, &cfg.realm, addr)
            .expect("服务端应接受自己签发的凭据");

        // 服务端算出的 key 应与「用户名+realm+密码」推出的一致
        assert_eq!(key, generate_auth_key(username, &cfg.realm, credential));
    }

    #[test]
    /// 用户名就是过期时间戳,必须落在未来
    fn username_is_future_expiry() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let cfg = test_cfg();
        let servers = ice_servers(Some(&cfg));
        let username = servers[1].username.as_ref().unwrap();
        let expiry: u64 = username.parse().expect("用户名应是纯时间戳");
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        assert!(expiry > now, "凭据不能一签发就过期");
    }
}
