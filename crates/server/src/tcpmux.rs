//! 把若干条 TCP 连接多路复用成一个「UDP 式」的 [`Conn`],供 TURN 服务使用。
//!
//! ## 为什么需要它
//!
//! `turn` crate 的 `ServerConfig.conn_configs` 接受的是 `util::Conn` ——
//! 一个面向数据包的接口(`recv_from` 返回「一条消息 + 对端地址」),为 UDP 设计。
//! 而 TURN over TCP 的连接是**动态到达**的,且是字节流。
//!
//! 解法:维护 `对端地址 → 写半边` 的映射,
//! - `recv_from` 从共享队列里取出「已分帧的消息 + 来源地址」
//! - `send_to` 按地址查到对应连接写回去
//!
//! TURN 服务器完全感知不到底层是 TCP —— 它的五元组逻辑只依赖地址,
//! 而不同 TCP 连接的对端地址天然互不相同。
//!
//! 这样企业防火墙看到的只是一条到 443 的普通 TCP(套上 TLS 后就是 HTTPS),
//! UDP 被整体封禁的环境下依然能中继。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, mpsc};
use webrtc_util::{Conn, Error as UtilError};

use crate::framing::FrameBuffer;

type UtilResult<T> = Result<T, UtilError>;

/// 单条连接的写半边。用 trait object 以便同时支持明文 TCP 和 TLS 流。
type Writer = Box<dyn AsyncWrite + Send + Sync + Unpin>;

/// 入站队列容量。满了说明 TURN 处理不过来,此时丢弃新消息优于无限堆积 ——
/// TURN 之上跑的是 DTLS/SCTP,自带重传。
const INBOX_CAPACITY: usize = 1024;

/// 多路复用的 TCP「伪 UDP」连接。
pub struct TcpMuxConn {
    local: SocketAddr,
    inbox_rx: Mutex<mpsc::Receiver<(Vec<u8>, SocketAddr)>>,
    inbox_tx: mpsc::Sender<(Vec<u8>, SocketAddr)>,
    writers: Arc<Mutex<HashMap<SocketAddr, Writer>>>,
}

impl TcpMuxConn {
    pub fn new(local: SocketAddr) -> Arc<Self> {
        let (inbox_tx, inbox_rx) = mpsc::channel(INBOX_CAPACITY);
        Arc::new(Self {
            local,
            inbox_rx: Mutex::new(inbox_rx),
            inbox_tx,
            writers: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// 接管一条新连接:注册写半边,并起一个读循环把分帧后的消息投进队列。
    ///
    /// `peer` 是对端地址,必须唯一 —— TURN 靠它区分不同客户端。
    pub async fn attach<R, W>(self: &Arc<Self>, peer: SocketAddr, reader: R, writer: W)
    where
        R: AsyncRead + Send + Unpin + 'static,
        W: AsyncWrite + Send + Sync + Unpin + 'static,
    {
        self.writers.lock().await.insert(peer, Box::new(writer));

        let inbox = self.inbox_tx.clone();
        let writers = self.writers.clone();
        tokio::spawn(async move {
            let mut reader = reader;
            let mut fb = FrameBuffer::new();
            let mut chunk = vec![0u8; 16 * 1024];

            loop {
                let n = match reader.read(&mut chunk).await {
                    Ok(0) => break, // 对端关闭
                    Ok(n) => n,
                    Err(err) => {
                        tracing::debug!(%peer, error = %err, "TURN/TCP 读取出错");
                        break;
                    }
                };
                fb.extend(&chunk[..n]);

                loop {
                    match fb.next_message() {
                        Ok(Some(msg)) => {
                            if inbox.try_send((msg, peer)).is_err() {
                                // 队列满或已关闭:丢弃,上层协议会重传
                                tracing::warn!(%peer, "TURN 入站队列已满,丢弃消息");
                            }
                        }
                        Ok(None) => break,
                        Err(err) => {
                            // 流已错位,继续读只会读到垃圾
                            tracing::debug!(%peer, error = %err, "TURN/TCP 分帧失败,断开");
                            writers.lock().await.remove(&peer);
                            return;
                        }
                    }
                }
            }

            writers.lock().await.remove(&peer);
            tracing::debug!(%peer, "TURN/TCP 连接结束");
        });
    }

    /// 当前活跃连接数(观测与测试用)
    pub async fn connection_count(&self) -> usize {
        self.writers.lock().await.len()
    }
}

#[async_trait::async_trait]
impl Conn for TcpMuxConn {
    async fn connect(&self, _addr: SocketAddr) -> UtilResult<()> {
        // 服务端方向不会主动 connect
        Err(UtilError::Other("TcpMuxConn 不支持主动连接".into()))
    }

    async fn recv(&self, buf: &mut [u8]) -> UtilResult<usize> {
        let (n, _) = self.recv_from(buf).await?;
        Ok(n)
    }

    async fn recv_from(&self, buf: &mut [u8]) -> UtilResult<(usize, SocketAddr)> {
        let mut rx = self.inbox_rx.lock().await;
        let (msg, peer) = rx
            .recv()
            .await
            .ok_or_else(|| UtilError::Other("TcpMuxConn 已关闭".into()))?;
        if msg.len() > buf.len() {
            // 缓冲区放不下就丢弃这条,不能截断 —— 截断会让 TURN 解析出错误结果
            return Err(UtilError::Other(format!(
                "缓冲区 {} 字节放不下 {} 字节的消息",
                buf.len(),
                msg.len()
            )));
        }
        buf[..msg.len()].copy_from_slice(&msg);
        Ok((msg.len(), peer))
    }

    async fn send(&self, _buf: &[u8]) -> UtilResult<usize> {
        Err(UtilError::Other("TcpMuxConn 必须用 send_to".into()))
    }

    async fn send_to(&self, buf: &[u8], target: SocketAddr) -> UtilResult<usize> {
        let mut writers = self.writers.lock().await;
        let Some(w) = writers.get_mut(&target) else {
            // 连接已断开。不算错误 —— UDP 语义下发给不存在的对端也是静默的
            return Ok(buf.len());
        };
        match w.write_all(buf).await {
            Ok(()) => Ok(buf.len()),
            Err(err) => {
                writers.remove(&target);
                Err(UtilError::Other(format!("TURN/TCP 写出失败: {err}")))
            }
        }
    }

    fn local_addr(&self) -> UtilResult<SocketAddr> {
        Ok(self.local)
    }

    fn remote_addr(&self) -> Option<SocketAddr> {
        None // 多路复用,没有单一对端
    }

    async fn close(&self) -> UtilResult<()> {
        self.writers.lock().await.clear();
        Ok(())
    }

    fn as_any(&self) -> &(dyn std::any::Any + Send + Sync) {
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    fn addr(port: u16) -> SocketAddr {
        format!("127.0.0.1:{port}").parse().unwrap()
    }

    /// 造一条合法的 STUN 消息
    fn stun(body_len: usize, marker: u8) -> Vec<u8> {
        let mut v = vec![marker; 20 + body_len];
        v[0] = 0x00;
        v[1] = 0x01;
        v[2..4].copy_from_slice(&(body_len as u16).to_be_bytes());
        v
    }

    #[tokio::test]
    async fn delivers_message_with_source_address() {
        let mux = TcpMuxConn::new(addr(3478));
        let (client, server) = duplex(4096);
        let (sr, sw) = tokio::io::split(server);
        mux.attach(addr(50001), sr, sw).await;

        let msg = stun(8, 0xAB);
        let (mut cr, mut cw) = tokio::io::split(client);
        cw.write_all(&msg).await.unwrap();

        let mut buf = vec![0u8; 1500];
        let (n, from) = mux.recv_from(&mut buf).await.unwrap();
        assert_eq!(&buf[..n], &msg[..], "消息应原样送达");
        assert_eq!(from, addr(50001), "来源地址应是该连接的对端");

        // 回写应能被客户端读到
        let reply = stun(4, 0xCD);
        mux.send_to(&reply, addr(50001)).await.unwrap();
        let mut got = vec![0u8; reply.len()];
        cr.read_exact(&mut got).await.unwrap();
        assert_eq!(got, reply, "回写应原样到达客户端");
    }

    #[tokio::test]
    /// 两条连接的消息必须带各自的来源地址,不能串味
    async fn multiplexes_two_connections() {
        let mux = TcpMuxConn::new(addr(3478));

        let (c1, s1) = duplex(4096);
        let (r1, w1) = tokio::io::split(s1);
        mux.attach(addr(50001), r1, w1).await;

        let (c2, s2) = duplex(4096);
        let (r2, w2) = tokio::io::split(s2);
        mux.attach(addr(50002), r2, w2).await;

        assert_eq!(mux.connection_count().await, 2);

        let m1 = stun(4, 0x11);
        let m2 = stun(4, 0x22);
        let (_, mut w1c) = tokio::io::split(c1);
        let (_, mut w2c) = tokio::io::split(c2);
        w1c.write_all(&m1).await.unwrap();
        w2c.write_all(&m2).await.unwrap();

        // 收两条,顺序不保证,按来源归类
        let mut seen: HashMap<SocketAddr, Vec<u8>> = HashMap::new();
        for _ in 0..2 {
            let mut buf = vec![0u8; 1500];
            let (n, from) = mux.recv_from(&mut buf).await.unwrap();
            seen.insert(from, buf[..n].to_vec());
        }
        assert_eq!(seen.get(&addr(50001)), Some(&m1));
        assert_eq!(seen.get(&addr(50002)), Some(&m2));
    }

    #[tokio::test]
    /// 一次 write 里塞多条消息,必须被正确切开
    async fn splits_batched_writes() {
        let mux = TcpMuxConn::new(addr(3478));
        let (client, server) = duplex(4096);
        let (sr, sw) = tokio::io::split(server);
        mux.attach(addr(50001), sr, sw).await;

        let a = stun(4, 0xA1);
        let b = stun(8, 0xB2);
        let mut wire = a.clone();
        wire.extend_from_slice(&b);
        let (_, mut cw) = tokio::io::split(client);
        cw.write_all(&wire).await.unwrap();

        let mut buf = vec![0u8; 1500];
        let (n1, _) = mux.recv_from(&mut buf).await.unwrap();
        assert_eq!(&buf[..n1], &a[..]);
        let (n2, _) = mux.recv_from(&mut buf).await.unwrap();
        assert_eq!(&buf[..n2], &b[..]);
    }

    #[tokio::test]
    /// 发给已断开的对端不应报错(UDP 语义)
    async fn send_to_unknown_peer_is_silent() {
        let mux = TcpMuxConn::new(addr(3478));
        let n = mux.send_to(&stun(0, 0), addr(59999)).await.unwrap();
        assert_eq!(n, 20, "应假装发出去了");
    }

    #[tokio::test]
    /// 分帧失败必须断开该连接,而不是继续读垃圾
    async fn drops_connection_on_bad_framing() {
        let mux = TcpMuxConn::new(addr(3478));
        let (client, server) = duplex(4096);
        let (sr, sw) = tokio::io::split(server);
        mux.attach(addr(50001), sr, sw).await;
        assert_eq!(mux.connection_count().await, 1);

        // 0x80 既不是 STUN 也不是 ChannelData
        let (_, mut cw) = tokio::io::split(client);
        cw.write_all(&[0x80, 0, 0, 0, 0, 0, 0, 0]).await.unwrap();

        // 读循环应清掉这条连接
        for _ in 0..50 {
            if mux.connection_count().await == 0 {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("分帧失败后连接未被清理");
    }

    #[tokio::test]
    /// 对端关闭后应从写表里摘掉,避免泄漏
    async fn cleans_up_on_eof() {
        let mux = TcpMuxConn::new(addr(3478));
        let (client, server) = duplex(4096);
        let (sr, sw) = tokio::io::split(server);
        mux.attach(addr(50001), sr, sw).await;
        assert_eq!(mux.connection_count().await, 1);

        drop(client);

        for _ in 0..50 {
            if mux.connection_count().await == 0 {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("EOF 后连接未被清理");
    }
}
