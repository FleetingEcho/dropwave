//! ICE 服务器配置。
//!
//! P1 阶段只返回公共 STUN;P5 会在这里接入内置 TURN,
//! 届时改为按连接生成短时效 HMAC 凭据(见 PLAN.md §5)。

use serde::{Deserialize, Serialize};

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

/// 下发给客户端的 ICE 服务器列表。
///
/// 后续接入 TURN 时,在这里追加带凭据的 `turn:` / `turns:` 条目即可,
/// 调用方(signaling)无需改动。
pub fn ice_servers() -> Vec<IceServer> {
    vec![IceServer {
        urls: vec![
            "stun:stun.l.google.com:19302".to_string(),
            "stun:stun.cloudflare.com:3478".to_string(),
        ],
        username: None,
        credential: None,
    }]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    /// 无凭据时不应序列化 username / credential 字段
    fn omits_empty_credentials() {
        let json = serde_json::to_value(&ice_servers()[0]).unwrap();
        assert!(json.get("username").is_none());
        assert!(json.get("credential").is_none());
        assert_eq!(json["urls"].as_array().unwrap().len(), 2);
    }
}
