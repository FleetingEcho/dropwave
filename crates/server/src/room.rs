//! 房间管理 —— 纯内存,不落盘(PLAN.md §3)。
//!
//! 并发模型:`DashMap<房间码, Room>`,每个房间内部是普通 `HashMap`,
//! 靠 DashMap 的分片锁保护。所有对外方法都保证「拿锁 → 改 → 立刻放锁」,
//! 绝不跨 await 持锁。

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::Message;
use dashmap::DashMap;
use dashmap::mapref::entry::Entry;
use parking_lot::Mutex;
use serde_json::Value;

use crate::proto::{ErrorCode, Peer, PeerId, RelayFile, RoomMode, ServerMsg};
use crate::relay::RelayStore;

// ─────────────────────────── 常量(对应 PROTOCOL.md §1.6) ───────────────────────────

/// 去混淆字母表:剔除了 0/O/1/I/L 等易混字符,共 32 个。
pub const ROOM_CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
/// 房间码长度。
pub const ROOM_CODE_LEN: usize = 6;
/// 房间人数上限。
pub const MAX_ROOM_SIZE: usize = 8;
/// 房间 TTL:15 分钟无活动即回收。
pub const ROOM_TTL: Duration = Duration::from_secs(15 * 60);
/// TTL 扫描周期。
pub const SWEEP_INTERVAL: Duration = Duration::from_secs(60);
/// `signal.data` 大小上限:64 KiB。
pub const MAX_SIGNAL_BYTES: usize = 64 * 1024;

/// 加入速率限制:滑动窗口长度。
pub const RATE_WINDOW: Duration = Duration::from_secs(30);
/// 加入速率限制:窗口内允许的 create/join 次数。
pub const RATE_MAX: usize = 20;

/// HTTP 上传/下载凭据长度(PROTOCOL.md §8.4)。
pub const TOKEN_LEN: usize = 32;
/// 凭据字母表:大小写字母 + 数字,URL 安全。
const TOKEN_ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/// 生成房间码时的最大重试次数。32^6 ≈ 10^9,正常情况下第一次就成功。
const CODE_RETRY: usize = 64;

/// 推送给某个 peer 的发送端。写任务在 `signaling` 里消费。
pub type Tx = tokio::sync::mpsc::UnboundedSender<Message>;

// ─────────────────────────── 数据结构 ───────────────────────────

/// 房间内的一个成员:元信息 + 推送通道 + 该连接的 HTTP 凭据。
struct Member {
    peer: Peer,
    tx: Tx,
    /// 当前有效的 token(尚未签发时为空)。成员移除时一并吊销。
    token: String,
}

/// 一个房间。
struct Room {
    members: HashMap<PeerId, Member>,
    /// 最后一次活动时间,用于 TTL 回收。
    last_active: Instant,
    /// 传输模式(PROTOCOL.md §8.2),默认 direct。
    mode: RoomMode,
    /// 上传模式下已落盘的文件元数据。磁盘文件名是 `RelayFile::id`。
    files: Vec<RelayFile>,
}

impl Room {
    fn new(now: Instant) -> Self {
        Self {
            members: HashMap::new(),
            last_active: now,
            mode: RoomMode::default(),
            files: Vec::new(),
        }
    }

    /// 向房间内当前所有成员推送。
    fn broadcast(&self, msg: &ServerMsg) {
        let text = msg.to_text();
        for m in self.members.values() {
            // 发送失败说明对端写任务已退出,清理由它自己的 leave 流程负责。
            let _ = m.tx.send(Message::Text(text.clone().into()));
        }
    }
}

/// token → 它绑定的(房间码, peerId)。
#[derive(Clone)]
struct TokenInfo {
    code: String,
    peer: PeerId,
}

/// 全局房间表 + 速率限制器 + 中转文件存储。
pub struct Hub {
    rooms: DashMap<String, Room>,
    /// 按客户端 IP 记录最近的 create/join 时间戳(滑动窗口)。
    rate: Mutex<HashMap<IpAddr, VecDeque<Instant>>>,
    /// HTTP 凭据表(PROTOCOL.md §8.4)。连接断开 / 房间销毁即移除。
    tokens: DashMap<String, TokenInfo>,
    /// 上传中转的落盘与配额。
    relay: Arc<RelayStore>,
}

impl Default for Hub {
    fn default() -> Self {
        Self::new()
    }
}

impl Hub {
    /// 默认构造:中转存储从环境变量读配置(不做磁盘 IO)。
    pub fn new() -> Self {
        Self::with_relay(RelayStore::from_env())
    }

    /// 指定中转存储(测试与自定义部署用)。
    pub fn with_relay(relay: Arc<RelayStore>) -> Self {
        Self {
            rooms: DashMap::new(),
            rate: Mutex::new(HashMap::new()),
            tokens: DashMap::new(),
            relay,
        }
    }

    /// 中转存储句柄。
    pub fn relay_store(&self) -> &Arc<RelayStore> {
        &self.relay
    }

    /// 当前房间数(测试与观测用)。
    pub fn room_count(&self) -> usize {
        self.rooms.len()
    }

    /// 房间人数。房间不存在返回 0。
    pub fn peer_count(&self, code: &str) -> usize {
        self.rooms.get(code).map_or(0, |r| r.members.len())
    }

    // ─────────────── 速率限制 ───────────────

    /// 是否允许该 IP 发起一次 create/join。允许时会记账。
    pub fn allow_join(&self, ip: IpAddr) -> bool {
        self.allow_join_at(ip, Instant::now())
    }

    /// 可注入时间的版本,便于单测滑动窗口。
    pub fn allow_join_at(&self, ip: IpAddr, now: Instant) -> bool {
        let mut map = self.rate.lock();
        let q = map.entry(ip).or_default();
        // 丢弃窗口外的记录
        while let Some(&front) = q.front() {
            if now.duration_since(front) >= RATE_WINDOW {
                q.pop_front();
            } else {
                break;
            }
        }
        if q.len() >= RATE_MAX {
            return false;
        }
        q.push_back(now);
        true
    }

    // ─────────────── 房间生命周期 ───────────────

    /// 创建房间,返回分配到的房间码。碰撞则重试。
    pub fn create_room(&self, peer: Peer, tx: Tx) -> anyhow::Result<String> {
        let now = Instant::now();
        for _ in 0..CODE_RETRY {
            let code = gen_code();
            match self.rooms.entry(code.clone()) {
                Entry::Occupied(_) => continue,
                Entry::Vacant(slot) => {
                    let mut room = Room::new(now);
                    room.members.insert(
                        peer.id.clone(),
                        Member {
                            peer,
                            tx,
                            token: String::new(),
                        },
                    );
                    slot.insert(room);
                    tracing::info!(room = %mask(&code), "房间创建");
                    return Ok(code);
                }
            }
        }
        anyhow::bail!("房间码空间耗尽,连续 {CODE_RETRY} 次碰撞")
    }

    /// 加入房间。成功时返回房间内的其他成员(不含自己),并向他们广播 `peer_joined`。
    pub fn join_room(&self, code: &str, peer: Peer, tx: Tx) -> Result<Vec<Peer>, ErrorCode> {
        let mut room = self.rooms.get_mut(code).ok_or(ErrorCode::RoomNotFound)?;
        if room.members.len() >= MAX_ROOM_SIZE {
            return Err(ErrorCode::RoomFull);
        }
        let others: Vec<Peer> = room.members.values().map(|m| m.peer.clone()).collect();
        room.broadcast(&ServerMsg::PeerJoined { peer: peer.clone() });
        let id = peer.id.clone();
        room.members.insert(
            id.clone(),
            Member {
                peer,
                tx,
                token: String::new(),
            },
        );
        room.last_active = Instant::now();
        tracing::info!(room = %mask(code), peer = %id, size = room.members.len(), "peer 加入");
        Ok(others)
    }

    /// 离开房间:移除成员 → 吊销其 token → 广播 `peer_left` → 房间空了立即销毁。
    ///
    /// 房间销毁时必须连带删掉该房间的全部中转文件(PROTOCOL.md §8.7 第 1 条)。
    pub fn leave(&self, code: &str, peer_id: &str) {
        let empty = {
            let Some(mut room) = self.rooms.get_mut(code) else {
                return;
            };
            if let Some(gone) = room.members.remove(peer_id) {
                if !gone.token.is_empty() {
                    self.tokens.remove(&gone.token);
                }
                room.broadcast(&ServerMsg::PeerLeft {
                    id: peer_id.to_string(),
                });
                room.last_active = Instant::now();
                tracing::info!(room = %mask(code), peer = %peer_id, "peer 离开");
            }
            room.members.is_empty()
            // 这里必须让 guard 出作用域,否则下面的 remove_if 会自锁
        };
        if empty && let Some((_, room)) = self.rooms.remove_if(code, |_, r| r.members.is_empty()) {
            self.destroy(code, room);
            tracing::info!(room = %mask(code), "房间销毁(已空)");
        }
    }

    /// 房间已从表中摘除后的收尾:吊销 token + 删除中转文件。
    fn destroy(&self, code: &str, room: Room) {
        for m in room.members.values() {
            if !m.token.is_empty() {
                self.tokens.remove(&m.token);
            }
        }
        self.relay.drop_room(code, &room.files);
    }

    /// 转发 signal。`data` 不解析,只做大小与目标校验。
    pub fn relay(&self, code: &str, from: &str, to: &str, data: Value) -> Result<(), ErrorCode> {
        let mut room = self.rooms.get_mut(code).ok_or(ErrorCode::RoomNotFound)?;
        // 目标必须在同一房间内,且不能是自己
        if to == from || !room.members.contains_key(to) {
            return Err(ErrorCode::PeerNotFound);
        }
        let msg = ServerMsg::Signal {
            from: from.to_string(),
            data,
        };
        let text = msg.to_text();
        if text.len() > MAX_SIGNAL_BYTES + 4096 {
            // 兜底:即便调用方漏检也不放过超大包
            return Err(ErrorCode::BadRequest);
        }
        let member = room.members.get(to).ok_or(ErrorCode::PeerNotFound)?;
        let _ = member.tx.send(Message::Text(text.into()));
        room.last_active = Instant::now();
        Ok(())
    }

    // ─────────────── 上传模式(PROTOCOL.md §8) ───────────────

    /// 为某个连接签发 HTTP 凭据,并返回房间当前的模式与文件列表。
    ///
    /// 一次锁内完成,供 `joined` 使用(§8.3 / §8.4)。同一成员重复签发会
    /// 吊销旧 token —— 一条连接同时只有一个有效凭据。
    pub fn session_info(
        &self,
        code: &str,
        peer_id: &str,
    ) -> Option<(RoomMode, Vec<RelayFile>, String)> {
        let token = gen_token();
        let mut room = self.rooms.get_mut(code)?;
        let member = room.members.get_mut(peer_id)?;
        let old = std::mem::replace(&mut member.token, token.clone());
        let snapshot = (room.mode, room.files.clone(), token.clone());
        drop(room);
        if !old.is_empty() {
            self.tokens.remove(&old);
        }
        self.tokens.insert(
            token,
            TokenInfo {
                code: code.to_string(),
                peer: peer_id.to_string(),
            },
        );
        Some(snapshot)
    }

    /// 校验凭据:token 必须存在且绑定在同一房间上,返回其 peerId(§8.4)。
    pub fn verify_token(&self, code: &str, token: &str) -> Option<PeerId> {
        let info = self.tokens.get(token)?;
        (info.code == code).then(|| info.peer.clone())
    }

    /// 房间当前模式。房间不存在返回 `None`。
    pub fn room_mode(&self, code: &str) -> Option<RoomMode> {
        self.rooms.get(code).map(|r| r.mode)
    }

    /// 切换房间模式(§8.3.1)。
    ///
    /// - 目标模式与当前一致 → 无操作、不广播
    /// - 否则广播 `mode_changed` 给**全体(含发起者)**,并删除该房间已上传的
    ///   全部文件、逐个广播 `relay_file_removed`(§8.2:不做跨模式续传)
    ///
    /// 该操作对客户端不会失败,失败只在服务器内部静默(房间不存在 / 不是成员)。
    pub fn set_mode(&self, code: &str, by: &str, mode: RoomMode) -> Result<(), ErrorCode> {
        let dropped: Vec<RelayFile>;
        {
            let mut room = self.rooms.get_mut(code).ok_or(ErrorCode::RoomNotFound)?;
            if !room.members.contains_key(by) {
                return Err(ErrorCode::PeerNotFound);
            }
            if room.mode == mode {
                return Ok(());
            }
            room.mode = mode;
            room.last_active = Instant::now();
            dropped = std::mem::take(&mut room.files);
            room.broadcast(&ServerMsg::ModeChanged {
                mode,
                by: by.to_string(),
            });
            for f in &dropped {
                room.broadcast(&ServerMsg::RelayFileRemoved {
                    id: f.id.clone(),
                    by: by.to_string(),
                });
            }
        }
        // 落盘删除放在锁外
        for f in &dropped {
            self.relay.drop_file(code, f);
        }
        tracing::info!(room = %mask(code), ?mode, dropped = dropped.len(), "房间模式切换");
        Ok(())
    }

    /// 登记一个上传完成的文件并广播 `relay_file_added` 给全体(含上传者)。
    ///
    /// 返回 `BadRequest` 表示房间已不在 relay 模式(调用方转 409)。
    pub fn add_file(&self, code: &str, file: RelayFile) -> Result<(), ErrorCode> {
        let mut room = self.rooms.get_mut(code).ok_or(ErrorCode::RoomNotFound)?;
        if room.mode != RoomMode::Relay {
            return Err(ErrorCode::BadRequest);
        }
        if !room.members.contains_key(&file.from) {
            return Err(ErrorCode::Forbidden);
        }
        room.files.push(file.clone());
        room.last_active = Instant::now();
        room.broadcast(&ServerMsg::RelayFileAdded { file });
        Ok(())
    }

    /// 查一个文件的元数据。
    pub fn find_file(&self, code: &str, id: &str) -> Option<RelayFile> {
        let room = self.rooms.get(code)?;
        room.files.iter().find(|f| f.id == id).cloned()
    }

    /// 房间当前的文件列表(测试与观测用)。
    pub fn files(&self, code: &str) -> Vec<RelayFile> {
        self.rooms
            .get(code)
            .map(|r| r.files.clone())
            .unwrap_or_default()
    }

    /// 上传者撤回一个文件(§8.5)。非上传者一律 `Forbidden`。
    pub fn remove_file(&self, code: &str, id: &str, by: &str) -> Result<(), ErrorCode> {
        let file;
        {
            let mut room = self.rooms.get_mut(code).ok_or(ErrorCode::RoomNotFound)?;
            let idx = room
                .files
                .iter()
                .position(|f| f.id == id)
                .ok_or(ErrorCode::RoomNotFound)?;
            if room.files[idx].from != by {
                return Err(ErrorCode::Forbidden);
            }
            file = room.files.remove(idx);
            room.last_active = Instant::now();
            room.broadcast(&ServerMsg::RelayFileRemoved {
                id: file.id.clone(),
                by: by.to_string(),
            });
        }
        self.relay.drop_file(code, &file);
        tracing::info!(room = %mask(code), "中转文件已被上传者删除");
        Ok(())
    }

    // ─────────────── TTL 回收 ───────────────

    /// 扫描并回收过期房间,返回回收数量。
    pub fn sweep_at(&self, now: Instant) -> usize {
        let mut expired = Vec::new();
        for entry in self.rooms.iter() {
            if now.duration_since(entry.last_active) >= ROOM_TTL {
                expired.push(entry.key().clone());
            }
        }
        for code in &expired {
            // 过期房间里可能还挂着连接,直接丢弃 tx,写任务会因通道关闭而退出
            if let Some((_, room)) = self.rooms.remove(code) {
                self.destroy(code, room);
            }
            tracing::info!(room = %mask(code), "房间销毁(TTL 过期)");
        }
        expired.len()
    }

    /// 清理速率限制表中窗口外的 IP 记录,防止长期运行后无界增长。
    pub fn prune_rate_at(&self, now: Instant) {
        let mut map = self.rate.lock();
        map.retain(|_, q| {
            while let Some(&front) = q.front() {
                if now.duration_since(front) >= RATE_WINDOW {
                    q.pop_front();
                } else {
                    break;
                }
            }
            !q.is_empty()
        });
    }

    /// 后台 TTL 回收任务,每 60s 扫一次。
    pub fn spawn_sweeper(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let hub = Arc::clone(self);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(SWEEP_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                let now = Instant::now();
                let n = hub.sweep_at(now);
                hub.prune_rate_at(now);
                if n > 0 {
                    tracing::debug!(count = n, "TTL 扫描回收房间");
                }
            }
        })
    }

    // ─────────────── 测试辅助 ───────────────

    /// 直接改写房间的最后活动时间(仅测试)。
    #[cfg(test)]
    fn set_last_active(&self, code: &str, t: Instant) {
        if let Some(mut room) = self.rooms.get_mut(code) {
            room.last_active = t;
        }
    }
}

// ─────────────────────────── 工具函数 ───────────────────────────

/// 生成一个 6 位房间码。
pub fn gen_code() -> String {
    (0..ROOM_CODE_LEN)
        .map(|_| ROOM_CODE_ALPHABET[rand::random_range(0..ROOM_CODE_ALPHABET.len())] as char)
        .collect()
}

/// 生成一个 32 字符的 HTTP 凭据(PROTOCOL.md §8.4)。
pub fn gen_token() -> String {
    (0..TOKEN_LEN)
        .map(|_| TOKEN_ALPHABET[rand::random_range(0..TOKEN_ALPHABET.len())] as char)
        .collect()
}

/// 日志脱敏:房间码只记前 2 位(PLAN.md §5「房间码不入日志」)。
pub fn mask(code: &str) -> String {
    let head: String = code.chars().take(2).collect();
    format!("{head}****")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::DeviceKind;
    use std::collections::HashSet;
    use tokio::sync::mpsc;

    fn peer(n: u8) -> Peer {
        Peer {
            id: format!("{n:032x}"),
            name: format!("peer-{n}"),
            kind: DeviceKind::Desktop,
        }
    }

    fn chan() -> (Tx, mpsc::UnboundedReceiver<Message>) {
        mpsc::unbounded_channel()
    }

    /// 房间码格式:长度 6,字符全部来自去混淆字母表
    #[test]
    fn code_format() {
        for _ in 0..1000 {
            let c = gen_code();
            assert_eq!(c.chars().count(), ROOM_CODE_LEN);
            assert!(c.bytes().all(|b| ROOM_CODE_ALPHABET.contains(&b)), "{c}");
        }
    }

    /// 房间码分布足够散(1000 次生成基本不应重复)
    #[test]
    fn code_is_random_enough() {
        let set: HashSet<String> = (0..1000).map(|_| gen_code()).collect();
        assert!(set.len() > 990, "重复过多: {}", set.len());
    }

    /// 创建房间时碰撞要重试,不能覆盖已有房间
    #[test]
    fn create_retries_on_collision() {
        let hub = Hub::new();
        let mut codes = HashSet::new();
        let mut keep = Vec::new();
        for i in 0..200u8 {
            let (tx, rx) = chan();
            keep.push(rx);
            let code = hub.create_room(peer(i), tx).unwrap();
            assert!(codes.insert(code.clone()), "房间码重复: {code}");
        }
        assert_eq!(hub.room_count(), 200);
        // 每个房间都只有创建者一人,没有被覆盖
        for c in &codes {
            assert_eq!(hub.peer_count(c), 1);
        }
    }

    /// 人数上限 8,第 9 人回 room_full
    #[test]
    fn enforces_room_capacity() {
        let hub = Hub::new();
        let (tx, _rx0) = chan();
        let code = hub.create_room(peer(0), tx).unwrap();
        let mut keep = Vec::new();
        for i in 1..MAX_ROOM_SIZE as u8 {
            let (tx, rx) = chan();
            keep.push(rx);
            assert!(
                hub.join_room(&code, peer(i), tx).is_ok(),
                "第 {i} 人应能加入"
            );
        }
        assert_eq!(hub.peer_count(&code), MAX_ROOM_SIZE);

        let (tx, _rx) = chan();
        assert_eq!(
            hub.join_room(&code, peer(99), tx).unwrap_err(),
            ErrorCode::RoomFull
        );
        assert_eq!(hub.peer_count(&code), MAX_ROOM_SIZE);
    }

    /// 加入不存在的房间回 room_not_found
    #[test]
    fn join_unknown_room() {
        let hub = Hub::new();
        let (tx, _rx) = chan();
        assert_eq!(
            hub.join_room("ZZZZZZ", peer(1), tx).unwrap_err(),
            ErrorCode::RoomNotFound
        );
    }

    /// 加入时向既有成员广播 peer_joined;离开时广播 peer_left
    #[test]
    fn presence_broadcast() {
        let hub = Hub::new();
        let (tx0, mut rx0) = chan();
        let code = hub.create_room(peer(0), tx0).unwrap();
        let (tx1, _rx1) = chan();
        let others = hub.join_room(&code, peer(1), tx1).unwrap();
        assert_eq!(others, vec![peer(0)]);

        let got = rx0.try_recv().unwrap();
        let Message::Text(t) = got else {
            panic!("应为文本帧")
        };
        assert!(t.contains("peer_joined"), "{t}");

        hub.leave(&code, &peer(1).id);
        let Message::Text(t) = rx0.try_recv().unwrap() else {
            panic!("应为文本帧")
        };
        assert!(t.contains("peer_left"), "{t}");
    }

    /// 最后一人离开后房间立即销毁
    #[test]
    fn empty_room_is_destroyed() {
        let hub = Hub::new();
        let (tx, _rx) = chan();
        let code = hub.create_room(peer(0), tx).unwrap();
        assert_eq!(hub.room_count(), 1);
        hub.leave(&code, &peer(0).id);
        assert_eq!(hub.room_count(), 0);
        // 重复 leave 不应 panic
        hub.leave(&code, &peer(0).id);
    }

    /// signal 只在同房间内转发,目标不存在回 peer_not_found
    #[test]
    fn relay_checks_membership() {
        let hub = Hub::new();
        let (tx0, _rx0) = chan();
        let code = hub.create_room(peer(0), tx0).unwrap();
        let (tx1, mut rx1) = chan();
        hub.join_room(&code, peer(1), tx1).unwrap();

        hub.relay(&code, &peer(0).id, &peer(1).id, serde_json::json!({"k":1}))
            .unwrap();
        let Message::Text(t) = rx1.try_recv().unwrap() else {
            panic!("应为文本帧")
        };
        assert!(t.contains("\"t\":\"signal\""), "{t}");
        assert!(t.contains(&peer(0).id));

        assert_eq!(
            hub.relay(&code, &peer(0).id, "nobody", serde_json::json!({}))
                .unwrap_err(),
            ErrorCode::PeerNotFound
        );
        // 不能给自己发
        assert_eq!(
            hub.relay(&code, &peer(0).id, &peer(0).id, serde_json::json!({}))
                .unwrap_err(),
            ErrorCode::PeerNotFound
        );
    }

    /// 速率限制:窗口内最多 RATE_MAX 次,窗口滑过后恢复
    #[test]
    fn rate_limit_sliding_window() {
        let hub = Hub::new();
        let ip: IpAddr = "203.0.113.7".parse().unwrap();
        let t0 = Instant::now();

        for i in 0..RATE_MAX {
            assert!(hub.allow_join_at(ip, t0), "第 {i} 次应放行");
        }
        assert!(!hub.allow_join_at(ip, t0), "第 21 次应被限流");

        // 窗口内偏移一点,仍然限流
        assert!(!hub.allow_join_at(ip, t0 + Duration::from_secs(29)));
        // 窗口滑过,旧记录全部过期
        assert!(hub.allow_join_at(ip, t0 + RATE_WINDOW));

        // 不同 IP 互不影响
        let other: IpAddr = "198.51.100.1".parse().unwrap();
        assert!(hub.allow_join_at(other, t0));
    }

    /// 速率限制是逐条过期的,不是整窗清零
    #[test]
    fn rate_limit_expires_incrementally() {
        let hub = Hub::new();
        let ip: IpAddr = "203.0.113.9".parse().unwrap();
        let t0 = Instant::now();
        // 前 10 次在 t0,后 10 次在 t0+20s
        for _ in 0..10 {
            assert!(hub.allow_join_at(ip, t0));
        }
        for _ in 0..10 {
            assert!(hub.allow_join_at(ip, t0 + Duration::from_secs(20)));
        }
        assert!(!hub.allow_join_at(ip, t0 + Duration::from_secs(20)));
        // t0+31s:前 10 条过期,腾出 10 个名额
        for _ in 0..10 {
            assert!(hub.allow_join_at(ip, t0 + Duration::from_secs(31)));
        }
        assert!(!hub.allow_join_at(ip, t0 + Duration::from_secs(31)));
    }

    /// 速率表清理:窗口外的 IP 记录整条移除
    #[test]
    fn prune_drops_stale_ips() {
        let hub = Hub::new();
        let ip: IpAddr = "203.0.113.11".parse().unwrap();
        let t0 = Instant::now();
        assert!(hub.allow_join_at(ip, t0));
        assert_eq!(hub.rate.lock().len(), 1);

        hub.prune_rate_at(t0 + Duration::from_secs(5));
        assert_eq!(hub.rate.lock().len(), 1, "窗口内不应清理");

        hub.prune_rate_at(t0 + RATE_WINDOW);
        assert_eq!(hub.rate.lock().len(), 0, "窗口外应整条移除");
    }

    /// TTL 扫描只回收过期房间
    #[test]
    fn sweeper_collects_only_expired() {
        let hub = Hub::new();
        let (tx, _rx) = chan();
        let stale = hub.create_room(peer(0), tx).unwrap();
        let (tx, _rx2) = chan();
        let fresh = hub.create_room(peer(1), tx).unwrap();

        let now = Instant::now();
        hub.set_last_active(&stale, now - ROOM_TTL - Duration::from_secs(1));
        hub.set_last_active(&fresh, now);

        assert_eq!(hub.sweep_at(now), 1);
        assert_eq!(hub.room_count(), 1);
        assert_eq!(hub.peer_count(&fresh), 1);
        assert_eq!(hub.peer_count(&stale), 0);
    }

    // ─────────────── 上传模式(PROTOCOL.md §8) ───────────────

    /// 拿到房间内下一条文本帧的 `t`
    fn next_t(rx: &mut mpsc::UnboundedReceiver<Message>) -> String {
        let Message::Text(t) = rx.try_recv().expect("应有消息") else {
            panic!("应为文本帧")
        };
        serde_json::from_str::<Value>(&t).unwrap()["t"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn relay_file(id: &str, from: &str, size: u64) -> RelayFile {
        RelayFile {
            id: id.to_string(),
            name: "x.bin".to_string(),
            size,
            mime: "application/octet-stream".to_string(),
            from: from.to_string(),
            at: 1,
        }
    }

    /// token:签发 → 校验 → 房间不匹配失败 → 离开即失效
    #[test]
    fn token_lifecycle() {
        let hub = Hub::new();
        let (tx, _rx) = chan();
        let code = hub.create_room(peer(0), tx).unwrap();
        let (mode, files, token) = hub.session_info(&code, &peer(0).id).unwrap();
        assert_eq!(mode, RoomMode::Direct);
        assert!(files.is_empty());
        assert_eq!(token.chars().count(), TOKEN_LEN);

        assert_eq!(hub.verify_token(&code, &token), Some(peer(0).id));
        assert_eq!(hub.verify_token("ZZZZZZ", &token), None, "房间必须匹配");
        assert_eq!(hub.verify_token(&code, "nope"), None);

        // 重新签发会吊销旧的,一条连接只有一个有效凭据
        let (_, _, token2) = hub.session_info(&code, &peer(0).id).unwrap();
        assert_ne!(token, token2);
        assert_eq!(hub.verify_token(&code, &token), None, "旧 token 应已吊销");

        // 离开 → 立即失效
        hub.leave(&code, &peer(0).id);
        assert_eq!(hub.verify_token(&code, &token2), None);
    }

    /// set_mode:广播给全体(含发起者),重复设置不广播
    #[test]
    fn set_mode_broadcasts_to_everyone() {
        let hub = Hub::new();
        let (tx0, mut rx0) = chan();
        let code = hub.create_room(peer(0), tx0).unwrap();
        let (tx1, mut rx1) = chan();
        hub.join_room(&code, peer(1), tx1).unwrap();
        assert_eq!(next_t(&mut rx0), "peer_joined");

        hub.set_mode(&code, &peer(0).id, RoomMode::Relay).unwrap();
        assert_eq!(next_t(&mut rx0), "mode_changed", "发起者本人也要收到");
        assert_eq!(next_t(&mut rx1), "mode_changed");
        assert_eq!(hub.room_mode(&code), Some(RoomMode::Relay));

        // 切到已是的模式 → 无操作、不广播(§8.3.1)
        hub.set_mode(&code, &peer(0).id, RoomMode::Relay).unwrap();
        assert!(rx0.try_recv().is_err(), "重复设置不应有广播");
    }

    /// 切模式会清空已上传的文件,并逐个广播 relay_file_removed
    #[test]
    fn set_mode_clears_files() {
        let hub = Hub::new();
        let (tx0, mut rx0) = chan();
        let code = hub.create_room(peer(0), tx0).unwrap();
        hub.set_mode(&code, &peer(0).id, RoomMode::Relay).unwrap();
        assert_eq!(next_t(&mut rx0), "mode_changed");

        hub.add_file(&code, relay_file(&"a".repeat(32), &peer(0).id, 10))
            .unwrap();
        assert_eq!(next_t(&mut rx0), "relay_file_added");
        assert_eq!(hub.files(&code).len(), 1);

        hub.set_mode(&code, &peer(0).id, RoomMode::Direct).unwrap();
        assert_eq!(next_t(&mut rx0), "mode_changed");
        assert_eq!(next_t(&mut rx0), "relay_file_removed");
        assert!(hub.files(&code).is_empty());
        assert_eq!(hub.relay_store().usage(Some(&code)), 0);

        // direct 模式下不接受登记
        assert_eq!(
            hub.add_file(&code, relay_file(&"b".repeat(32), &peer(0).id, 1))
                .unwrap_err(),
            ErrorCode::BadRequest
        );
    }

    /// 只有上传者本人能删,别人一律 forbidden
    #[test]
    fn only_uploader_removes_file() {
        let hub = Hub::new();
        let (tx0, mut rx0) = chan();
        let code = hub.create_room(peer(0), tx0).unwrap();
        let (tx1, mut rx1) = chan();
        hub.join_room(&code, peer(1), tx1).unwrap();
        hub.set_mode(&code, &peer(0).id, RoomMode::Relay).unwrap();

        let id = "c".repeat(32);
        hub.add_file(&code, relay_file(&id, &peer(0).id, 100))
            .unwrap();
        assert_eq!(hub.find_file(&code, &id).unwrap().from, peer(0).id);

        assert_eq!(
            hub.remove_file(&code, &id, &peer(1).id).unwrap_err(),
            ErrorCode::Forbidden
        );
        assert_eq!(hub.files(&code).len(), 1, "越权删除不能生效");

        hub.remove_file(&code, &id, &peer(0).id).unwrap();
        assert!(hub.files(&code).is_empty());
        assert!(hub.find_file(&code, &id).is_none());
        // 不存在的文件
        assert_eq!(
            hub.remove_file(&code, &id, &peer(0).id).unwrap_err(),
            ErrorCode::RoomNotFound
        );

        // 两人都应收到 relay_file_removed
        for rx in [&mut rx0, &mut rx1] {
            let mut seen = false;
            while let Ok(Message::Text(t)) = rx.try_recv() {
                if t.contains("relay_file_removed") {
                    assert!(t.contains(&peer(0).id), "by 必须是删除者");
                    seen = true;
                }
            }
            assert!(seen, "应收到 relay_file_removed");
        }
    }

    /// 房间销毁(空 / TTL)时文件与配额都要清掉
    #[test]
    fn destroy_releases_files_and_quota() {
        let hub = Hub::new();
        let (tx, _rx) = chan();
        let code = hub.create_room(peer(0), tx).unwrap();
        hub.set_mode(&code, &peer(0).id, RoomMode::Relay).unwrap();
        hub.add_file(&code, relay_file(&"d".repeat(32), &peer(0).id, 4096))
            .unwrap();
        assert_eq!(
            hub.relay_store().usage(Some(&code)),
            0,
            "记账由上传路径负责"
        );

        hub.leave(&code, &peer(0).id);
        assert_eq!(hub.room_count(), 0);
        assert!(hub.files(&code).is_empty());

        // TTL 路径同理
        let (tx, _rx) = chan();
        let code = hub.create_room(peer(1), tx).unwrap();
        hub.set_mode(&code, &peer(1).id, RoomMode::Relay).unwrap();
        let (_, _, token) = hub.session_info(&code, &peer(1).id).unwrap();
        hub.add_file(&code, relay_file(&"e".repeat(32), &peer(1).id, 8))
            .unwrap();
        hub.set_last_active(&code, Instant::now() - ROOM_TTL - Duration::from_secs(1));
        assert_eq!(hub.sweep_at(Instant::now()), 1);
        assert!(hub.files(&code).is_empty());
        assert_eq!(
            hub.verify_token(&code, &token),
            None,
            "房间没了 token 也要失效"
        );
    }

    /// 凭据长度与字母表
    #[test]
    fn token_shape() {
        for _ in 0..200 {
            let t = gen_token();
            assert_eq!(t.len(), TOKEN_LEN);
            assert!(t.bytes().all(|b| TOKEN_ALPHABET.contains(&b)), "{t}");
        }
        let set: HashSet<String> = (0..500).map(|_| gen_token()).collect();
        assert_eq!(set.len(), 500, "token 必须唯一");
    }

    /// 日志脱敏只保留前两位
    #[test]
    fn mask_hides_code() {
        assert_eq!(mask("A2B3C4"), "A2****");
        assert_eq!(mask("A"), "A****");
        assert_eq!(mask(""), "****");
    }
}
