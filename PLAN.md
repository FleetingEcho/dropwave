# DropWave — 实施计划

> 单二进制、零存储的 WebRTC 点对点文件传输。
> Rust + React + Tailwind + shadcn,rust-embed 打包,一个可执行文件部署。

---

## 0. 已确定的产品决策

| 决策项 | 选择 |
|---|---|
| 房间拓扑 | 多设备房间,一发多收(广播) |
| 接收落盘 | 优先 File System Access API,不支持则降级内存 Blob |
| NAT 兜底 | 内置 TURN,三级降级(直连 → TURN/UDP → TURN over TLS:443) |
| 视觉方向 | 暗色 + 霓虹渐变 / 玻璃拟态 |
| 服务器存储 | 无。房间状态纯内存,进程重启即全清 |

---

## 1. 网络方案:为什么是「内置 TURN + 443 端口复用」

### 1.1 内存不是瓶颈

服务器不落盘,中继只是把字节从 socket A 搬到 socket B。每条中继连接的常驻内存就是收发缓冲区(64KB 级别):

- 100 路并发中继 ≈ 50MB
- axum 自身基线 ≈ 15MB

1C1G 的小机器完全扛得住。真正的成本是**出网带宽和 CPU**(基本是 memcpy),这两个可以限流,内存不用担心。

### 1.2 公司 VPN 的真实拦路虎是 UDP 被整体封禁

不是 NAT 穿透失败,是企业网络直接封 UDP。解法:

> **TURN over TCP + TLS,跑在 443 端口,和 HTTP 服务共用同一个监听端口。**

共用端口靠**首字节 demux**:

| 首字节 | 协议 |
|---|---|
| `0x16` | TLS 握手 |
| `0x00`–`0x03` | STUN(TURN 连接的第一条消息) |
| 其余(ASCII) | 明文 HTTP |

peek 一个字节即可分流。对企业防火墙而言,全部流量就是「访问一个 HTTPS 网站」,无任何可疑特征,VPN 环境通过率极高。

> ⚠️ **实现期修正**:初版计划把 ChannelData 的 `0x40`–`0x4F` 也列为 TURN,
> 这是**错的** —— 该区间与 ASCII 大写字母完全重叠:`G`=0x47(GET)、
> `H`=0x48(HEAD)、`D`=0x44(DELETE)、`O`=0x4F(OPTIONS)。按此实现会把
> 所有 HTTP 请求误判成 TURN,网站直接打不开(已实测复现)。
>
> 正确做法是**只认 STUN 段**:TURN 连接的第一条消息必然是 STUN Allocate,
> ChannelData 只在分配建立之后出现,那时连接早已归属 TURN,后续字节由
> `TcpMuxConn` 的分帧器处理,不再经过分流判定。

### 1.3 三级降级

| 优先级 | 路径 | 服务器成本 |
|---|---|---|
| 1 | host / srflx 直连(STUN) | 0 |
| 2 | TURN over UDP | 带宽 |
| 3 | TURN over TLS:443 | 带宽,VPN 兜底 |

ICE 自行按优先级选路,直连成功绝不走中继。

### 1.4 ⚠️ 广播 + 中继的流量放大

一发多收是 mesh 拓扑,发送端要给 N 个接收方各发一份。若 N 个人都走中继,服务器出网流量 = `文件大小 × N`。

**对策:**
- 房间人数上限 **8**
- 中继路径单独限速,设全局带宽配额
- UI 上标示每个 peer 是「直连」还是「中继」,让用户有感知

---

## 2. 项目结构

```
dropwave/
├─ Cargo.toml                 # workspace
├─ crates/
│  ├─ server/                 # axum + rust-embed + 信令 + 端口 demux
│  │  ├─ src/main.rs
│  │  ├─ src/signaling.rs     # WebSocket 房间与 SDP/ICE 中转
│  │  ├─ src/room.rs          # DashMap 房间表 + TTL 回收
│  │  ├─ src/demux.rs         # 首字节分流 HTTP / TLS / STUN
│  │  └─ src/assets.rs        # rust-embed + brotli 预压缩静态资源
│  └─ turn/                   # TURN server 封装
├─ web/
│  ├─ src/
│  │  ├─ core/                # 传输引擎(纯 TS,零 React 依赖,可单测)
│  │  │  ├─ peer.ts           # Perfect Negotiation
│  │  │  ├─ transfer.ts       # 分片/组帧/背压/重组
│  │  │  ├─ protocol.ts       # 帧格式与控制消息类型
│  │  │  └─ sink.ts           # FSA / Blob 落盘抽象
│  │  ├─ workers/
│  │  │  ├─ reader.worker.ts  # 文件切片 + 组帧
│  │  │  └─ hash.worker.ts    # BLAKE3 增量校验
│  │  ├─ components/          # shadcn + 业务组件
│  │  └─ store/               # zustand
│  └─ dist/                   # 构建产物,由 rust-embed 嵌入
└─ build.rs                   # 触发 pnpm build
```

**技术栈**

- 后端:`axum` · `tokio` · `rust-embed` · `dashmap` · `tokio-tungstenite` · `rustls-acme`
- 前端:`React 19` · `TypeScript` · `Tailwind v4` · `shadcn/ui` · `motion` · `zustand` · `vite`

**构建要点**

- `rust-embed` 关掉 `debug-embed` feature —— dev 走文件系统热更新,release 才嵌入
- 静态资源构建时预压缩为 brotli 存入二进制,请求直接返回 `Content-Encoding: br`,省 CPU 也省体积
- `build.rs` 检测 `web/dist` 时间戳,必要时调用 `pnpm build`

---

## 3. 信令与房间

- **房间码**:6 位,取自去混淆字母表 `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`(32 字符)≈ 10⁹ 组合
- **防爆破**:按 IP 的加入速率限制 + 失败退避
- **状态**:`DashMap<RoomCode, Room>`,纯内存,15 分钟无活动自动回收
- **服务器职责**:只转发 SDP / ICE candidate,不解析内容
- **presence**:成员变化广播,前端渲染在线设备列表(设备类型图标 + 随机动物名,无需登录)

---

## 4. 传输引擎

> 「性能好」和「互相发不出错」都落在这一层。写成不依赖 React 的独立 TS 模块,便于单测。

### 4.1 连接建立 —— Perfect Negotiation

双向同时发文件时,两端可能同时发 offer 造成 glare(SDP 冲突),这是「互相发会出错」的头号原因。

按 `peerId` 字典序决定 polite / impolite:
- **impolite** 方:忽略冲突的远端 offer,坚持自己的
- **polite** 方:冲突时回滚自己的 offer,接受对方的

这是 W3C 推荐的标准解法,能彻底消除竞态。

### 4.2 通道设计

```
control channel   : ordered, reliable, JSON
                    → 元数据 / 进度 / ACK / 取消 / 校验结果

data channel × 4  : ordered, reliable, binary
                    → 并发传输
```

**为什么是 4 条**:单条 SCTP 流受 RTT 制约跑不满带宽;开太多则调度开销上升。4 是吞吐/开销的甜点值。多文件时按队列分配到空闲通道;单个大文件也可切段并行走多通道,乱序到达由 `chunkIndex` 重组。

### 4.3 分片与帧格式

- **chunk = 64 KiB**(现代浏览器 SCTP 单消息上限 256KB,64K 是吞吐/延迟平衡点)
- **帧头 12 字节**:

```
┌──────────┬──────────────┬──────────┬─────────────┐
│ fileId   │ chunkIndex   │ flags    │ payload     │
│ u32 (LE) │ u32 (LE)     │ u32 (LE) │ ≤ 64 KiB    │
└──────────┴──────────────┴──────────┴─────────────┘
```

### 4.4 背压(必做)

```
bufferedAmountLowThreshold = 4 MB
bufferedAmount > 16 MB      → 暂停从文件读取
onbufferedamountlow          → 恢复读取
```

不做背压的话,传大文件会直接把标签页 OOM —— 这是绝大多数同类项目的通病。

### 4.5 Web Worker

文件切片、组帧、哈希计算全部放进 Worker,用 Transferable ArrayBuffer 零拷贝传出。主线程只接收进度事件(**节流到 10Hz**)。

效果:传 10GB 文件时 UI 依然满帧,进度条丝滑。

### 4.6 接收落盘

**能力探测** → 有 `showSaveFilePicker` / `showDirectoryPicker` 走流式写盘,否则降级内存 Blob 并在 UI 提示大小上限(~1–2GB)。

**关键细节**:文件选择器必须在用户手势中调用。流程设计为:

```
发送方选文件
   → 接收方看到文件清单
   → 点「接收」(← 这一下就是用户手势)
   → 弹 showDirectoryPicker 选目录
   → 之后所有文件流式写入该目录,无需再次交互
```

多文件体验因此非常顺,不会每个文件弹一次框。

### 4.7 完整性校验

- 每个文件传完做一次 **BLAKE3** 校验(Worker 内增量计算,不额外读盘)
- 对不上则自动重传该文件
- 逐 chunk 校验没必要 —— SCTP 自带 CRC32c

### 4.8 文字 / 剪贴板

短文本走 control channel 直发,UI 上是独立消息流。支持粘贴即发送。

---

## 5. 安全性

- **DTLS-SRTP 端到端加密**:即使走 TURN 中继,服务器也解不开内容,只看到密文字节。这点可以直接作为产品首页卖点。
- 房间码不入日志
- 零持久化:无数据库、无磁盘写入、无 session 存储
- TURN 凭据用短时效 HMAC(基于共享密钥 + 时间戳生成),不硬编码长期账号

---

## 6. UI 设计:暗色 + 霓虹玻璃

开工前先用 `frontend-design` skill 定视觉基调。大方向:

### 色彩

```css
/* 底色不用纯黑,带蓝紫倾向 */
--bg:        oklch(0.15 0.02 275);
/* 分层靠亮度递进,而非叠白色透明层 */
--surface-1: oklch(0.19 0.02 275);
--surface-2: oklch(0.23 0.02 275);

/* 主强调:霓虹青绿 —— 主 CTA、进度 */
--accent:    oklch(0.78 0.19 165);
/* 次强调:洋红 —— 仅用于活跃传输态 */
--active:    oklch(0.70 0.24 340);
```

### 材质

玻璃卡片 `backdrop-blur-xl` + 1px 内发光边框:

```css
box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.08);
```

**克制使用** —— 只用在房间面板和文件卡,滥用会糊成一片。

### 主视觉

房间建立后,中央是一个带呼吸感的连接指示器;传输中变成流动光带,**速率越高流动越快** —— 性能数据本身就是动效。

### 排版与动效

- 界面字体 Geist / Inter
- 速率、文件大小等数字用 `tabular-nums`,防跳动
- 传输列表用 `motion` 的 layout 动画
- 进度条用 CSS 变量驱动,避免每帧 re-render

---

## 7. 分阶段落地

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **P0** | Rust 骨架:axum + rust-embed + 单二进制构建跑通 | `./dropwave` 启动能看到 React 页面 |
| **P1** | 信令:房间创建/加入/presence/SDP 中转 | 两个标签页能看到彼此 |
| **P2** | 传输引擎:Perfect Negotiation + 单文件 + 背压 | 传 1GB 文件不崩、UI 不卡 |
| **P3** | 多文件队列 + 多通道并发 + 双向同传 | 两端同时互发 10 个文件全部正确 |
| **P4** | FSA 流式落盘 + 校验重传 + 文字消息 | 传 10GB 文件成功 |
| **P5a** | 内置 TURN(UDP)+ 短时效凭据 | ✅ 真客户端可分配中继 |
| **P5b** | 单端口复用 + TURN over TCP | ✅ TCP 通道上可分配中继 |
| **P5c** | TLS 终结(`turns:` / HTTPS) | ⬜ 需真实域名 + 证书 |
| **P6** | 视觉打磨 + 动效 + 移动端适配 | — |
| **P7** | 一发多收广播 + 人数上限 + 中继限流 | 1 发 3 收稳定 |

**顺序理由**:先把 1:1 打磨到极致(P0–P4),再上网络兜底(P5)和广播(P7)。广播建立在稳定的 1:1 之上,顺序反了会非常痛苦。

---

## 8. 待定事项

1. **TURN crate 选型(P5 前定)**
   - `turn-rs` —— 功能完整,但需适配端口复用
   - `str0m` —— 更底层,可控性强,工作量大
   - 倾向 `turn-rs`,到 P5 时先做技术验证再定

2. **域名与 TLS 证书**
   - 443 端口方案需要真实域名 + 证书
   - 可内置 `rustls-acme` 自动申请 Let's Encrypt
   - 待确认:是否有现成域名

3. **同目录下已有 `pairdrop-rs` 项目** —— 待确认是否有可复用部分,或本项目是其重写
