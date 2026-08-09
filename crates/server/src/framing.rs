//! TURN over TCP 的消息分帧(RFC 5766 §2.1、RFC 6062)。
//!
//! UDP 上每个数据报天然就是一条消息;TCP 是字节流,必须自己切。
//! 好在 TURN 用到的两类消息头部都自带长度,不需要额外的长度前缀:
//!
//! ```text
//! STUN 消息(首字节高 2 位为 00,即 0x00..=0x3F):
//!   0               1               2               3
//!   ┌───────────────┬───────────────┬───────────────────────────────┐
//!   │      类型(2 字节,高 2 位为 0)  │      消息体长度(2 字节)        │
//!   ├───────────────────────────────────────────────────────────────┤
//!   │                   Magic Cookie + Transaction ID(16 字节)       │
//!   └───────────────────────────────────────────────────────────────┘
//!   总长 = 20 + 消息体长度
//!
//! ChannelData 消息(首字节 0x40..=0x7F):
//!   ┌───────────────┬───────────────────────────────────────────────┐
//!   │  通道号(2 字节) │            数据长度(2 字节)                    │
//!   └───────────────┴───────────────────────────────────────────────┘
//!   总长 = 4 + 数据长度,且在 TCP 上**必须补齐到 4 的倍数**(UDP 上不补)
//! ```
//!
//! 这个补齐差异是 TCP 分帧最容易写错的地方:少算补齐字节,后续所有消息
//! 都会错位,表现为「连上了但中继完全不工作」。

/// 一条消息在 TCP 上占用的字节数(含补齐),缓冲区不足时返回 `None`。
///
/// 返回 `Err` 表示首字节非法 —— 既不是 STUN 也不是 ChannelData,
/// 说明流已经错位或对端在乱发,调用方应直接断开这条连接。
pub fn framed_len(buf: &[u8]) -> Result<Option<usize>, FrameError> {
    let Some(&first) = buf.first() else {
        return Ok(None);
    };

    match first {
        // STUN:高 2 位为 00
        0x00..=0x3f => {
            if buf.len() < 20 {
                return Ok(None);
            }
            let body = u16::from_be_bytes([buf[2], buf[3]]) as usize;
            // STUN 消息体长度必须是 4 的倍数(RFC 5389 §6)
            if !body.is_multiple_of(4) {
                return Err(FrameError::UnalignedStunBody(body));
            }
            Ok(Some(20 + body))
        }
        // ChannelData:通道号 0x4000..=0x7FFF
        0x40..=0x7f => {
            if buf.len() < 4 {
                return Ok(None);
            }
            let len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
            // TCP 上补齐到 4 的倍数
            Ok(Some(4 + len.next_multiple_of(4)))
        }
        other => Err(FrameError::BadFirstByte(other)),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameError {
    /// 首字节既不是 STUN 也不是 ChannelData
    BadFirstByte(u8),
    /// STUN 消息体长度不是 4 的倍数
    UnalignedStunBody(usize),
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadFirstByte(b) => write!(f, "非法的 TURN 首字节 0x{b:02x}"),
            Self::UnalignedStunBody(n) => write!(f, "STUN 消息体长度 {n} 不是 4 的倍数"),
        }
    }
}

impl std::error::Error for FrameError {}

/// 单条 TCP 连接的分帧缓冲区。
///
/// 用法:把读到的字节 `extend` 进来,反复调用 `next_message` 直到返回 None。
#[derive(Debug, Default)]
pub struct FrameBuffer {
    buf: Vec<u8>,
}

/// 单条消息的长度上限。STUN 头部长度字段最大 65535,加上补齐足够覆盖;
/// 设上限是为了防止畸形输入让缓冲区无限增长。
pub const MAX_MESSAGE: usize = 20 + u16::MAX as usize + 4;

impl FrameBuffer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn extend(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    /// 切出下一条完整消息;不足一条时返回 `Ok(None)`。
    pub fn next_message(&mut self) -> Result<Option<Vec<u8>>, FrameError> {
        let Some(total) = framed_len(&self.buf)? else {
            return Ok(None);
        };
        if total > MAX_MESSAGE {
            return Err(FrameError::UnalignedStunBody(total));
        }
        if self.buf.len() < total {
            return Ok(None);
        }
        let rest = self.buf.split_off(total);
        let msg = std::mem::replace(&mut self.buf, rest);
        Ok(Some(msg))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一条 STUN 消息:20 字节头 + body
    fn stun(body_len: usize) -> Vec<u8> {
        let mut v = vec![0u8; 20 + body_len];
        v[0] = 0x00;
        v[1] = 0x01; // Binding Request
        v[2..4].copy_from_slice(&(body_len as u16).to_be_bytes());
        v
    }

    /// 造一条 ChannelData:4 字节头 + data,并补齐到 4 的倍数
    fn channel_data(data_len: usize) -> Vec<u8> {
        let padded = data_len.next_multiple_of(4);
        let mut v = vec![0u8; 4 + padded];
        v[0] = 0x40;
        v[1] = 0x01;
        v[2..4].copy_from_slice(&(data_len as u16).to_be_bytes());
        v
    }

    #[test]
    fn stun_length_includes_header() {
        assert_eq!(framed_len(&stun(8)).unwrap(), Some(28));
        assert_eq!(framed_len(&stun(0)).unwrap(), Some(20));
    }

    #[test]
    /// ChannelData 在 TCP 上必须补齐到 4 的倍数 —— 少算补齐会让流永久错位
    fn channel_data_is_padded_on_tcp() {
        // 5 字节数据 → 补到 8,总长 12
        assert_eq!(framed_len(&channel_data(5)).unwrap(), Some(12));
        // 已对齐则不额外补
        assert_eq!(framed_len(&channel_data(8)).unwrap(), Some(12));
        assert_eq!(framed_len(&channel_data(4)).unwrap(), Some(8));
    }

    #[test]
    fn incomplete_header_returns_none() {
        assert_eq!(framed_len(&[]).unwrap(), None);
        assert_eq!(framed_len(&[0x00, 0x01]).unwrap(), None, "STUN 头不足 20");
        assert_eq!(
            framed_len(&[0x40, 0x01]).unwrap(),
            None,
            "ChannelData 头不足 4"
        );
    }

    #[test]
    fn rejects_bad_first_byte() {
        // 0x16 是 TLS 握手,0x47 是 'G'(HTTP GET)—— 都不该走到这里
        assert!(matches!(
            framed_len(&[0x80, 0, 0, 0]),
            Err(FrameError::BadFirstByte(0x80))
        ));
        assert!(matches!(
            framed_len(&[0xff, 0, 0, 0]),
            Err(FrameError::BadFirstByte(0xff))
        ));
    }

    #[test]
    fn rejects_unaligned_stun_body() {
        let mut msg = stun(8);
        msg[2..4].copy_from_slice(&7u16.to_be_bytes()); // 7 不是 4 的倍数
        assert!(matches!(
            framed_len(&msg),
            Err(FrameError::UnalignedStunBody(7))
        ));
    }

    #[test]
    fn splits_multiple_messages_from_one_read() {
        let mut fb = FrameBuffer::new();
        let a = stun(8);
        let b = channel_data(5);
        let c = stun(0);
        let mut wire = a.clone();
        wire.extend_from_slice(&b);
        wire.extend_from_slice(&c);
        fb.extend(&wire);

        assert_eq!(fb.next_message().unwrap(), Some(a));
        assert_eq!(fb.next_message().unwrap(), Some(b));
        assert_eq!(fb.next_message().unwrap(), Some(c));
        assert_eq!(fb.next_message().unwrap(), None);
        assert!(fb.is_empty(), "全部消费后缓冲区应为空");
    }

    #[test]
    /// TCP 会在任意位置切断,逐字节喂入也必须能正确重组
    fn reassembles_across_arbitrary_splits() {
        let msg = stun(12);
        let mut fb = FrameBuffer::new();
        for (i, b) in msg.iter().enumerate() {
            fb.extend(&[*b]);
            if i + 1 < msg.len() {
                assert_eq!(fb.next_message().unwrap(), None, "第 {i} 字节后不应成帧");
            }
        }
        assert_eq!(fb.next_message().unwrap(), Some(msg));
    }

    #[test]
    /// 半条消息留在缓冲区,后续字节到达后应接上
    fn keeps_partial_tail() {
        let a = stun(4);
        let b = channel_data(9);
        let mut fb = FrameBuffer::new();
        fb.extend(&a);
        fb.extend(&b[..3]); // b 只到一半
        assert_eq!(fb.next_message().unwrap(), Some(a));
        assert_eq!(fb.next_message().unwrap(), None);
        assert_eq!(fb.len(), 3, "半条消息应留在缓冲区");

        fb.extend(&b[3..]);
        assert_eq!(fb.next_message().unwrap(), Some(b));
    }

    #[test]
    fn zero_length_channel_data() {
        let cd = channel_data(0);
        assert_eq!(cd.len(), 4);
        let mut fb = FrameBuffer::new();
        fb.extend(&cd);
        assert_eq!(fb.next_message().unwrap(), Some(cd));
    }
}
