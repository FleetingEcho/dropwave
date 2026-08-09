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

use crate::proto::{ErrorCode, Peer, PeerId, ServerMsg};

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

/// 生成房间码时的最大重试次数。32^6 ≈ 10^9,正常情况下第一次就成功。
const CODE_RETRY: usize = 64;

/// 推送给某个 peer 的发送端。写任务在 `signaling` 里消费。
pub type Tx = tokio::sync::mpsc::UnboundedSender<Message>;

// ─────────────────────────── 数据结构 ───────────────────────────

/// 房间内的一个成员:元信息 + 推送通道。
struct Member {
    peer: Peer,
    tx: Tx,
}

/// 一个房间。
struct Room {
    members: HashMap<PeerId, Member>,
    /// 最后一次活动时间,用于 TTL 回收。
    last_active: Instant,
}

impl Room {
    fn new(now: Instant) -> Self {
        Self {
            members: HashMap::new(),
            last_active: now,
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

/// 全局房间表 + 速率限制器。
pub struct Hub {
    rooms: DashMap<String, Room>,
    /// 按客户端 IP 记录最近的 create/join 时间戳(滑动窗口)。
    rate: Mutex<HashMap<IpAddr, VecDeque<Instant>>>,
}

impl Default for Hub {
    fn default() -> Self {
        Self::new()
    }
}

impl Hub {
    pub fn new() -> Self {
        Self {
            rooms: DashMap::new(),
            rate: Mutex::new(HashMap::new()),
        }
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
                    room.members.insert(peer.id.clone(), Member { peer, tx });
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
        room.members.insert(id.clone(), Member { peer, tx });
        room.last_active = Instant::now();
        tracing::info!(room = %mask(code), peer = %id, size = room.members.len(), "peer 加入");
        Ok(others)
    }

    /// 离开房间:移除成员 → 广播 `peer_left` → 房间空了立即销毁。
    pub fn leave(&self, code: &str, peer_id: &str) {
        let empty = {
            let Some(mut room) = self.rooms.get_mut(code) else {
                return;
            };
            if room.members.remove(peer_id).is_some() {
                room.broadcast(&ServerMsg::PeerLeft {
                    id: peer_id.to_string(),
                });
                room.last_active = Instant::now();
                tracing::info!(room = %mask(code), peer = %peer_id, "peer 离开");
            }
            room.members.is_empty()
            // 这里必须让 guard 出作用域,否则下面的 remove_if 会自锁
        };
        if empty {
            self.rooms.remove_if(code, |_, r| r.members.is_empty());
            tracing::info!(room = %mask(code), "房间销毁(已空)");
        }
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
            self.rooms.remove(code);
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

    /// 日志脱敏只保留前两位
    #[test]
    fn mask_hides_code() {
        assert_eq!(mask("A2B3C4"), "A2****");
        assert_eq!(mask("A"), "A****");
        assert_eq!(mask(""), "****");
    }
}
