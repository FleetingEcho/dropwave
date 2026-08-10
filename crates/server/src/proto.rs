//! 信令协议类型 —— 严格对应 PROTOCOL.md §1 与 `web/src/core/types.ts`。
//!
//! 约定:内部 tag 判别式为 `t`,变体名 snake_case。
//! `signal.data` 对服务器完全不透明,用 `serde_json::Value` 原样透传,
//! **不要**在这里定义 `SignalData` 的具体结构。

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ice::IceServer;

/// 服务器生成,uuid v4 的 simple 形式(32 个 hex 字符)。
pub type PeerId = String;

/// 显示名最大长度(PROTOCOL.md §1.4)。
pub const MAX_NAME_LEN: usize = 32;

/// 设备类型。四个变体均为 snake_case。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceKind {
    Desktop,
    Laptop,
    Phone,
    Tablet,
}

/// 房间成员。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Peer {
    pub id: PeerId,
    pub name: String,
    pub kind: DeviceKind,
}

/// 房间传输模式(PROTOCOL.md §8.2)。房间级,不是用户级。
///
/// - `direct` —— P2P 直连,文件不经服务器
/// - `relay`  —— 上传中转,文件明文落服务器磁盘,房间销毁时删除
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomMode {
    #[default]
    Direct,
    Relay,
}

/// 上传模式下服务器持有的一个文件(PROTOCOL.md §8.3)。
///
/// `name` / `mime` 是**纯元数据**,只存在内存里,绝不参与路径构造;
/// 磁盘文件名一律用服务器生成的 `id`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayFile {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
    /// 上传者
    pub from: PeerId,
    /// 上传完成时间戳(毫秒)
    pub at: u64,
}

/// 错误码(PROTOCOL.md §1.5 + §8)。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    RoomNotFound,
    QuotaExceeded,
    Forbidden,
    RoomFull,
    RateLimited,
    BadRequest,
    PeerNotFound,
}

impl ErrorCode {
    /// 给人看的默认描述。内容不作为契约的一部分,客户端应只依赖 `code`。
    pub fn message(self) -> &'static str {
        match self {
            ErrorCode::RoomNotFound => "room not found or expired",
            ErrorCode::QuotaExceeded => "storage quota exceeded",
            ErrorCode::Forbidden => "invalid or mismatched token",
            ErrorCode::RoomFull => "room is full",
            ErrorCode::RateLimited => "too many attempts, slow down",
            ErrorCode::BadRequest => "malformed message",
            ErrorCode::PeerNotFound => "peer not in room",
        }
    }
}

/// 客户端 → 服务器(PROTOCOL.md §1.2)。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ClientMsg {
    CreateRoom {
        name: String,
        kind: DeviceKind,
    },
    JoinRoom {
        room: String,
        name: String,
        kind: DeviceKind,
    },
    LeaveRoom,
    Signal {
        to: PeerId,
        data: Value,
    },
    /// 切换房间模式(PROTOCOL.md §8.3)。
    SetMode {
        mode: RoomMode,
    },
    Ping,
}

/// 服务器 → 客户端(PROTOCOL.md §1.3)。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ServerMsg {
    Joined {
        room: String,
        /// 线上字段名是 `self`,是 Rust 关键字,故做 rename。
        #[serde(rename = "self")]
        self_peer: Peer,
        peers: Vec<Peer>,
        /// 房间当前模式(PROTOCOL.md §8.3)
        mode: RoomMode,
        /// 已上传的文件,后加入者也能下载
        files: Vec<RelayFile>,
        /// 该连接的上传/下载凭据,断开即失效
        token: String,
    },
    PeerJoined {
        peer: Peer,
    },
    PeerLeft {
        id: PeerId,
    },
    Signal {
        from: PeerId,
        data: Value,
    },
    IceServers {
        servers: Vec<IceServer>,
    },
    /// 房间模式已切换,广播给全体(含发起者)
    ModeChanged {
        mode: RoomMode,
        by: PeerId,
    },
    /// 有人上传完一个文件
    RelayFileAdded {
        file: RelayFile,
    },
    /// 文件被删除(上传者撤回 / 模式切换)。`by` 是执行删除的人
    RelayFileRemoved {
        id: String,
        by: PeerId,
    },
    Error {
        code: ErrorCode,
        message: String,
    },
    Pong,
}

impl ServerMsg {
    /// 构造一个标准错误消息。
    pub fn error(code: ErrorCode) -> Self {
        ServerMsg::Error {
            code,
            message: code.message().to_string(),
        }
    }

    /// 序列化为 JSON 文本。序列化失败时退化为一个 bad_request 错误,
    /// 保证 handler 内绝不 panic。
    pub fn to_text(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| {
            r#"{"t":"error","code":"bad_request","message":"serialization failed"}"#.to_string()
        })
    }
}

/// 校验显示名:非空且 ≤ 32 字符(按 Unicode 字符数,不是字节数)。
pub fn valid_name(name: &str) -> bool {
    let n = name.chars().count();
    n > 0 && n <= MAX_NAME_LEN
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn peer() -> Peer {
        Peer {
            id: "0123456789abcdef0123456789abcdef".to_string(),
            name: "Cheerful Otter".to_string(),
            kind: DeviceKind::Laptop,
        }
    }

    /// `joined` 的 `self` 字段必须在 JSON 里叫 `self`,而不是 `self_peer`
    #[test]
    fn joined_renames_self_field() {
        let msg = ServerMsg::Joined {
            room: "A2B3C4".to_string(),
            self_peer: peer(),
            peers: vec![],
            mode: RoomMode::Direct,
            files: vec![],
            token: "t".repeat(32),
        };
        let v: Value = serde_json::from_str(&msg.to_text()).unwrap();
        assert_eq!(v["t"], "joined");
        assert_eq!(v["self"]["id"], peer().id);
        assert!(v.get("self_peer").is_none());
        // §8.3 的三个新字段必须在线上出现
        assert_eq!(v["mode"], "direct");
        assert_eq!(v["files"], json!([]));
        assert_eq!(v["token"].as_str().unwrap().len(), 32);

        // round-trip 回来仍然正确
        let back: ServerMsg = serde_json::from_value(v).unwrap();
        match back {
            ServerMsg::Joined { self_peer, .. } => assert_eq!(self_peer, peer()),
            other => panic!("变体错误: {other:?}"),
        }
    }

    /// 设备类型是 snake_case 的四个变体
    #[test]
    fn device_kind_snake_case() {
        for (kind, s) in [
            (DeviceKind::Desktop, "desktop"),
            (DeviceKind::Laptop, "laptop"),
            (DeviceKind::Phone, "phone"),
            (DeviceKind::Tablet, "tablet"),
        ] {
            assert_eq!(serde_json::to_value(kind).unwrap(), json!(s));
            assert_eq!(
                serde_json::from_value::<DeviceKind>(json!(s)).unwrap(),
                kind
            );
        }
    }

    /// 客户端消息各变体的判别式与字段名
    #[test]
    fn client_msg_round_trip() {
        let cases = vec![
            json!({"t":"create_room","name":"Otter","kind":"phone"}),
            json!({"t":"join_room","room":"A2B3C4","name":"Otter","kind":"tablet"}),
            json!({"t":"leave_room"}),
            json!({"t":"signal","to":"abc","data":{"kind":"hello","polite":true}}),
            json!({"t":"set_mode","mode":"relay"}),
            json!({"t":"set_mode","mode":"direct"}),
            json!({"t":"ping"}),
        ];
        for c in cases {
            let msg: ClientMsg = serde_json::from_value(c.clone()).unwrap();
            let back = serde_json::to_value(&msg).unwrap();
            assert_eq!(back, c, "round-trip 不一致");
        }
    }

    /// signal 的 data 必须原样透传,服务器不解析其结构
    #[test]
    fn signal_data_is_opaque() {
        let raw = json!({"t":"signal","to":"abc","data":{"任意":[1,2,{"x":null}]}});
        let msg: ClientMsg = serde_json::from_value(raw.clone()).unwrap();
        match msg {
            ClientMsg::Signal { data, .. } => assert_eq!(data, raw["data"]),
            other => panic!("变体错误: {other:?}"),
        }
    }

    /// 服务器消息各变体的线上形状
    #[test]
    fn server_msg_shapes() {
        assert_eq!(
            serde_json::to_value(ServerMsg::Pong).unwrap(),
            json!({"t":"pong"})
        );
        assert_eq!(
            serde_json::to_value(ServerMsg::PeerLeft { id: "x".into() }).unwrap(),
            json!({"t":"peer_left","id":"x"})
        );
        assert_eq!(
            serde_json::to_value(ServerMsg::error(ErrorCode::RoomFull)).unwrap()["code"],
            json!("room_full")
        );
        let v = serde_json::to_value(ServerMsg::IceServers {
            servers: crate::ice::ice_servers(None),
        })
        .unwrap();
        assert_eq!(v["t"], "ice_servers");
        assert!(v["servers"][0]["urls"].is_array());
    }

    /// §8 新增消息的线上形状,必须逐字段对齐 `web/src/core/types.ts`
    #[test]
    fn relay_msg_shapes() {
        let f = RelayFile {
            id: "0123456789abcdef0123456789abcdef".to_string(),
            name: "报告.pdf".to_string(),
            size: 4096,
            mime: "application/pdf".to_string(),
            from: peer().id,
            at: 1_700_000_000_000,
        };
        assert_eq!(
            serde_json::to_value(ServerMsg::RelayFileAdded { file: f.clone() }).unwrap(),
            json!({"t":"relay_file_added","file":{
                "id": f.id, "name": "报告.pdf", "size": 4096,
                "mime": "application/pdf", "from": peer().id, "at": 1_700_000_000_000u64
            }})
        );
        assert_eq!(
            serde_json::to_value(ServerMsg::RelayFileRemoved {
                id: "x".into(),
                by: "p".into()
            })
            .unwrap(),
            json!({"t":"relay_file_removed","id":"x","by":"p"})
        );
        assert_eq!(
            serde_json::to_value(ServerMsg::ModeChanged {
                mode: RoomMode::Relay,
                by: "p".into()
            })
            .unwrap(),
            json!({"t":"mode_changed","mode":"relay","by":"p"})
        );
    }

    /// 模式与新错误码的字面量
    #[test]
    fn mode_and_error_codes() {
        assert_eq!(serde_json::to_value(RoomMode::Direct).unwrap(), "direct");
        assert_eq!(serde_json::to_value(RoomMode::Relay).unwrap(), "relay");
        assert_eq!(RoomMode::default(), RoomMode::Direct);
        assert_eq!(
            serde_json::to_value(ErrorCode::QuotaExceeded).unwrap(),
            "quota_exceeded"
        );
        assert_eq!(
            serde_json::to_value(ErrorCode::Forbidden).unwrap(),
            "forbidden"
        );
    }

    /// 结构非法的输入必须反序列化失败(由调用方回 bad_request)
    #[test]
    fn rejects_malformed() {
        assert!(serde_json::from_str::<ClientMsg>(r#"{"t":"nope"}"#).is_err());
        assert!(serde_json::from_str::<ClientMsg>(r#"{"t":"create_room"}"#).is_err());
        assert!(
            serde_json::from_str::<ClientMsg>(r#"{"t":"create_room","name":"a","kind":"watch"}"#)
                .is_err()
        );
        assert!(serde_json::from_str::<ClientMsg>("not json").is_err());
    }

    /// 名字长度校验按 Unicode 字符数
    #[test]
    fn name_length_validation() {
        assert!(!valid_name(""));
        assert!(valid_name("水獭"));
        assert!(valid_name(&"a".repeat(32)));
        assert!(!valid_name(&"a".repeat(33)));
        assert!(valid_name(&"獭".repeat(32)));
        assert!(!valid_name(&"獭".repeat(33)));
    }
}
