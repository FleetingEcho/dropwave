# DropWave 协议契约

> **这是三方(Rust 后端 / 传输引擎 / UI)共用的唯一真相来源。**
> 任何一方都不得单方面修改本文件。需要改动请先提出,统一更新后再实现。

版本:`v1`

---

## 1. 信令层(WebSocket)

端点:`GET /ws`,升级为 WebSocket。全部消息为 **UTF-8 JSON 文本帧**。

### 1.1 通用信封

```ts
{ "t": "<type>", ...payload }
```

`t` 是判别式(discriminant)。Rust 侧用 `#[serde(tag = "t", rename_all = "snake_case")]`。

### 1.2 客户端 → 服务器

| `t` | 载荷 | 说明 |
|---|---|---|
| `create_room` | `{ name: string, kind: DeviceKind }` | 创建房间,服务器分配房间码 |
| `join_room` | `{ room: string, name: string, kind: DeviceKind }` | 加入已有房间 |
| `leave_room` | `{}` | 主动离开 |
| `signal` | `{ to: PeerId, data: unknown }` | 转发给房间内指定 peer,服务器不解析 `data` |
| `ping` | `{}` | 保活,服务器回 `pong` |

### 1.3 服务器 → 客户端

| `t` | 载荷 | 说明 |
|---|---|---|
| `joined` | `{ room: string, self: Peer, peers: Peer[] }` | 创建/加入成功。`peers` 不含自己 |
| `peer_joined` | `{ peer: Peer }` | 有新成员进入 |
| `peer_left` | `{ id: PeerId }` | 成员离开 |
| `signal` | `{ from: PeerId, data: unknown }` | 转发自其他 peer |
| `ice_servers` | `{ servers: RTCIceServer[] }` | 连接建立后立即下发一次。P1 阶段只含公共 STUN,`username` / `credential` **不存在**;P5 接入 TURN 后才会带短时效凭据。客户端不得假设这两个字段存在 |
| `error` | `{ code: ErrorCode, message: string }` | 见 §1.5 |
| `pong` | `{}` | — |

### 1.4 共享类型

```ts
type PeerId     = string;          // 服务器生成,uuid v4 简化形式,32 hex chars
type DeviceKind = "desktop" | "laptop" | "phone" | "tablet";

interface Peer {
  id:   PeerId;
  name: string;      // 客户端自取的显示名(随机动物名),服务器仅做长度校验 ≤ 32
  kind: DeviceKind;
}

interface RTCIceServer {
  urls:       string | string[];
  username?:  string;
  credential?: string;
}
```

### 1.5 错误码

| `code` | 触发条件 |
|---|---|
| `room_not_found` | 房间码不存在或已过期 |
| `room_full` | 房间已满(上限 8) |
| `rate_limited` | 加入速率超限 |
| `bad_request` | JSON 结构非法 / 字段越界 |
| `peer_not_found` | `signal.to` 指向的 peer 不在房间内 |

### 1.6 服务器约束

- 房间码:6 位,字母表 `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`
- 房间人数上限:**8**
- 房间 TTL:**15 分钟**无活动后回收
- `signal.data` 完全不透明,服务器仅做大小校验
- 全部状态在内存,不落盘

### 1.7 边界情形(P1 实现期补充定义)

以下情形初版协议未定义,现予钉死。**实现方不得自行发挥。**

| 情形 | 约定行为 |
|---|---|
| `join_room` 传入小写房间码 | 服务器 `trim()` + 转大写后匹配。**用户可以输小写。** |
| `signal.to` 指向自己 | 回 `peer_not_found` |
| 未加入房间就发 `signal` | 回 `peer_not_found`(注:语义不够精确,P5 时再考虑引入 `not_in_room`,届时需同步更新 `types.ts` 的 `ErrorCode`) |
| `data` 的 64 KiB 上限怎么量 | 按 **`data` 子树序列化后的字节数**计,不含 `{"t":"signal","to":...}` 信封 |
| 已在房间中再次 `create_room` / `join_room` | 视为**先隐式 leave 再执行**。其余成员会收到 `peer_left`,再收到 `peer_joined` |
| `leave_room` 的回执 | **无回执**,静默成功。客户端不要等待响应 |
| `PeerId` 的生存期 | **绑定 WebSocket 连接,而非房间**。同一连接上 leave→rejoin,`PeerId` 不变。⚠️ 这直接影响 §2 的 polite 判定,双方必须按此假设实现 |

---

## 2. Peer 协商:Perfect Negotiation

`data` 字段承载以下三种之一(由传输引擎定义,服务器不感知):

```ts
type SignalData =
  | { kind: "description"; description: RTCSessionDescriptionInit }
  | { kind: "candidate";   candidate: RTCIceCandidateInit | null };
```

> 初版曾有 `{ kind: "hello"; polite: boolean }`。既然 polite 由双方各自从 `PeerId` 独立推导,
> 它是纯冗余,已删除。**不要重新引入。**

**礼貌方判定**:比较双方 `PeerId` 的字典序,**较小者为 polite**。双方各自独立计算,无需协商。

---

## 3. 控制通道(RTCDataChannel `"ctrl"`)

- `ordered: true`,可靠传输
- 载荷为 **UTF-8 JSON 文本**
- 由 **发起连接的一方(impolite)** 创建;另一方通过 `ondatachannel` 接收

### 3.1 消息类型

```ts
type CtrlMsg =
  // ── 传输协商 ──
  | { t: "offer_files";  batchId: string; files: FileMeta[] }
  | { t: "accept_batch"; batchId: string; }
  | { t: "reject_batch"; batchId: string; reason?: string }
  | { t: "cancel_batch"; batchId: string }

  // ── 传输过程 ──
  | { t: "file_start";    batchId: string; fileId: number }
  | { t: "file_complete"; batchId: string; fileId: number; hash: string }   // 发送方声明 BLAKE3
  | { t: "file_verified"; batchId: string; fileId: number }                 // 接收方校验通过
  | { t: "file_failed";   batchId: string; fileId: number; reason: string } // 校验失败,请求重传
  | { t: "batch_complete"; batchId: string }

  // ── 文本消息 ──
  | { t: "text"; id: string; body: string; at: number }

  // ── 保活 ──
  | { t: "ping" }
  | { t: "pong" };

interface FileMeta {
  id:    number;   // 批次内唯一,从 0 递增
  name:  string;
  size:  number;   // 字节
  mime:  string;
  lastModified: number;
  chunks: number;  // ceil(size / CHUNK_SIZE)
}
```

### 3.2 一次传输的完整时序

```
发送方                                        接收方
  │                                             │
  ├── offer_files(batchId, files[]) ──────────► │
  │                                             │  用户点「接收」(用户手势)
  │                                             │  → showDirectoryPicker()
  │ ◄────────────── accept_batch(batchId) ──────┤
  │                                             │
  ├── file_start(0) ──────────────────────────► │
  ├══ [binary frames on data channels] ═══════► │  流式写盘
  ├── file_complete(0, hash) ─────────────────► │
  │                                             │  BLAKE3 校验
  │ ◄────────────── file_verified(0) ───────────┤
  │            (或 file_failed(0) → 重传该文件)  │
  │                  ⋮  (下一个文件)             │
  ├── batch_complete(batchId) ────────────────► │
```

### 3.3 批次并发规则(重要)

二进制帧头只有 `fileId`,**不含 batchId**。若同一 peer 同一方向上并发两个批次,`fileId` 会从 0 重复,帧无法归属。

因此规定:

> **同一 peer、同一方向,任意时刻只能有一个活跃批次。**

- 发送方在本地排队:前一批次收到 `batch_complete` 或失败/取消之前,后续批次不发 `offer_files`,只在 UI 上显示「排队中」
- 收发是两个独立方向,**互不影响** —— 双向同时互传是支持的,这正是 Perfect Negotiation 要保障的场景
- 文字消息走控制通道,不受批次队列阻塞
- 4 条数据通道是**单个批次内部**的并行手段,不是批次间的并行手段

这样帧头保持 12 字节不变。若将来确需批次并发,应从 `flags` 的保留位里切出批次序号,而不是加宽帧头。

### 3.4 边界情形

| 情形 | 约定行为 |
|---|---|
| 空文件(`size = 0`) | `chunks = 0`,不发任何数据帧。接收方在 `received >= chunks`(0 ≥ 0 立即成立)时即视为收齐,BLAKE3 空串哈希两侧一致 |
| `file_failed` 后的重传 | 重传**整个文件**(不做分片级重传)。同一文件最多重传 **2 次**,仍失败则整个批次 `batch:failed` |
| 接收方迟迟不 `accept_batch` / `reject_batch` | 发送方等待上限 **300 秒**(留足用户选目录的时间),超时按 `reject_batch` 处理并释放资源 |
| `batch_complete` 的发送时机 | 由发送方在**全部文件都收到 `file_verified` 之后**发出。不是最后一个文件 verified 就立刻发 |
| 收到未知 `fileId` 的帧或控制消息 | 丢弃并记警告,不断连 |

---

## 4. 数据通道与二进制帧

### 4.1 通道

- 通道名:`data-0` … `data-3`,共 **4 条**
- `ordered: true`,可靠传输
- 同样由 impolite 方创建

### 4.2 帧格式

固定 **12 字节小端头** + 载荷:

```
 0        4          8         12                    12+N
 ├────────┼──────────┼─────────┼──────────────────────┤
 │ fileId │chunkIndex│  flags  │       payload        │
 │  u32   │   u32    │   u32   │      ≤ 64 KiB        │
 └────────┴──────────┴─────────┴──────────────────────┘
```

- `fileId` — 对应 `FileMeta.id`
- `chunkIndex` — 该文件内的分片序号,从 0 递增
- `flags` — 位掩码,当前仅 `0x1 = LAST_CHUNK`,其余保留必须为 0
- 最后一个分片的 `payload` 长度可小于 `CHUNK_SIZE`

### 4.3 常量

```ts
export const CHUNK_SIZE          = 64 * 1024;   // 64 KiB
export const FRAME_HEADER_SIZE   = 12;
export const DATA_CHANNEL_COUNT  = 4;
export const HIGH_WATER_MARK     = 16 * 1024 * 1024;  // 暂停读取阈值
export const LOW_WATER_MARK      =  4 * 1024 * 1024;  // 恢复读取阈值
export const MAX_ROOM_SIZE       = 8;
export const PROGRESS_HZ         = 10;          // 进度事件节流频率
```

**分片调度**:同一文件的分片按 `chunkIndex % DATA_CHANNEL_COUNT` 静态分配到通道,接收方按 `chunkIndex` 重组。这样无需额外调度状态,且天然并行。

### 4.4 背压规则(强制)

发送方每写一帧后检查所在通道的 `bufferedAmount`:

- `> HIGH_WATER_MARK` → 暂停从文件读取,注册 `onbufferedamountlow`
- `bufferedAmountLowThreshold` 设为 `LOW_WATER_MARK`
- 事件触发 → 恢复读取

**不实现背压会导致大文件传输时标签页 OOM。这是硬性要求。**

---

## 5. 广播(一发多收)

- 发送方对房间内每个接收方各建一条 `RTCPeerConnection`,各自独立跑上述完整流程
- `batchId` 在所有接收方间**复用同一个值**,便于 UI 聚合展示
- 每个接收方独立 accept / reject,互不影响
- 每条连接独立背压,慢的接收方不阻塞快的(各自有独立的读取游标)

---

## 6. 传输引擎公开 API

> UI 层只依赖本节。引擎实现细节对 UI 不可见。
> 定义位于 `web/src/core/types.ts`(已由主控写好,**不得修改**)。

```ts
export interface EngineEvents {
  "room:joined":      { room: string; self: Peer };
  "room:error":       { code: string; message: string };
  "peer:joined":      { peer: Peer };
  "peer:left":        { id: PeerId };
  "peer:state":       { id: PeerId; state: PeerState };
  "batch:incoming":   { from: PeerId; batchId: string; files: FileMeta[] };
  "batch:progress":   { batchId: string; peerId: PeerId; sent: number; total: number; bps: number };
  "batch:done":       { batchId: string; peerId: PeerId };
  "batch:failed":     { batchId: string; peerId: PeerId; reason: string };
  "file:progress":    { batchId: string; peerId: PeerId; fileId: number; received: number; total: number };
  "text:received":    { from: PeerId; id: string; body: string; at: number };
}

export type PeerState = "connecting" | "direct" | "relayed" | "failed" | "closed";

export interface Engine {
  createRoom(name: string, kind: DeviceKind): Promise<void>;
  joinRoom(code: string, name: string, kind: DeviceKind): Promise<void>;
  leaveRoom(): void;

  /** 广播给房间内所有 peer,返回 batchId */
  sendFiles(files: File[]): Promise<string>;
  /** 接收方确认。sink 由 UI 在用户手势中创建 */
  acceptBatch(peerId: PeerId, batchId: string, sink: SinkFactory): void;
  rejectBatch(peerId: PeerId, batchId: string, reason?: string): void;
  cancelBatch(batchId: string): void;

  sendText(body: string): void;

  on<K extends keyof EngineEvents>(e: K, fn: (p: EngineEvents[K]) => void): () => void;
  destroy(): void;
}

/** 由 UI 在用户手势内构造(showDirectoryPicker),引擎按文件调用 */
export type SinkFactory = (meta: FileMeta) => Promise<FileSink>;

export interface FileSink {
  write(chunk: Uint8Array, offset: number): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
```

---

## 7. HTTP 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/` | 嵌入的 SPA(rust-embed) |
| `GET` | `/assets/*` | 静态资源,brotli 预压缩 |
| `GET` | `/ws` | WebSocket 信令升级 |
| `GET` | `/healthz` | `200 "ok"` |
| `POST` | `/api/rooms/{code}/files` | 上传(仅上传模式),见 §8.5 |
| `GET` | `/api/rooms/{code}/files/{id}` | 下载,见 §8.5 |
| `DELETE` | `/api/rooms/{code}/files/{id}` | 删除,见 §8.5 |
| `GET` | `/*` | SPA fallback → `index.html` |

---

## 8. 上传模式(中转)

### 8.1 为什么有这个模式

直连模式在企业 VPN / 严格防火墙下会失败,而完整的 TURN over TLS 方案要求
独占 443 端口 —— 部署环境不具备。上传模式用服务器中转换取「一定能用」。

**两种模式的取舍必须对用户如实呈现:**

| | 直连模式 | 上传模式 |
|---|---|---|
| 文件是否经过服务器 | 否 | **是,落磁盘** |
| 服务器能否看到内容 | 否(DTLS 端到端) | **能,是明文** |
| VPN / 严格防火墙 | 可能失败 | 可用 |
| 速度 | 受限于两端直连带宽 | 受限于服务器带宽 |
| 文件保留 | 不适用 | 房间销毁时立即删除 |

> ⚠️ 「零存储」「服务器只看到密文」这类文案**只对直连模式成立**,
> UI 上不得笼统宣称。

### 8.2 模式是房间级的

模式必须双方一致,否则一端在等 P2P、另一端在等上传。因此:

- 模式属于**房间**,不属于单个用户
- 房间内任何成员都可以切换,服务器广播给全体
- 切换时正在进行的传输一律取消(不做跨模式续传)
- 默认 `direct`

### 8.3 信令扩展

**客户端 → 服务器**

| `t` | 载荷 | 说明 |
|---|---|---|
| `set_mode` | `{ mode: RoomMode }` | 切换房间模式 |

**服务器 → 客户端**

| `t` | 载荷 | 说明 |
|---|---|---|
| `mode_changed` | `{ mode: RoomMode, by: PeerId }` | 模式已切换 |
| `relay_file_added` | `{ file: RelayFile }` | 有人上传完一个文件 |
| `relay_file_removed` | `{ id: string, by: PeerId }` | 文件被删除(上传者撤回) |

#### 广播范围(实现期补充,三方必须一致)

| 消息 | 是否发给发起者本人 |
|---|---|
| `mode_changed` | **发**。否则切换的人自己不会变,永远停在旧模式 |
| `relay_file_added` | **发**。文件列表的唯一来源是这条广播,客户端**不得**在上传成功回执里自行插入条目 —— 否则上传者会看到两条重复记录 |
| `relay_file_removed` | **发**。理由同上,删除也以广播为准 |

> 一句话原则:**服务器是文件列表和模式的唯一真相来源,客户端不做乐观更新。**

```ts
type RoomMode = "direct" | "relay";

interface RelayFile {
  id:       string;   // 服务器生成
  name:     string;
  size:     number;
  mime:     string;
  from:     PeerId;   // 上传者
  at:       number;   // 上传完成时间戳
}
```

`joined` 消息追加两个字段:

```ts
{ t: "joined"; room: string; self: Peer; peers: Peer[];
  mode: RoomMode;        // 房间当前模式
  files: RelayFile[];    // 已上传的文件(后加入的人也能下载)
  token: string; }       // 该连接的上传/下载凭据,见 §8.4
```

### 8.3.1 `set_mode` 的边界情形(实现期补充)

| 情形 | 约定行为 |
|---|---|
| 切到当前已是的模式 | 无操作,**不广播**,不报错 |
| 有上传正在进行时切回 `direct` | 允许。服务器中断进行中的上传(返回 409),并删掉半截文件 |
| 上传请求到达时房间不在 `relay` 模式 | `409`,响应体说明「房间不在上传模式」 |
| 并发 `set_mode` | 后到者胜,各自都广播。不做冲突检测 |
| `set_mode` 的失败回执 | 无。该操作不会失败 |

### 8.4 鉴权

上传下载走 HTTP,脱离了 WebSocket,因此需要凭据:

- 服务器在 `joined` 时为该连接签发一个 **32 字符随机 token**
- token 与「房间 + peer」绑定,连接断开即失效
- 上传:`X-Dropwave-Token` 请求头
- 下载:`?token=` 查询参数(`<a download>` 无法自定义请求头)

token 无效或房间不匹配 → `403`。

### 8.5 HTTP 接口

**上传**

```
POST /api/rooms/{code}/files
X-Dropwave-Token: <token>
X-Dropwave-Filename: <URL 编码的文件名>
X-Dropwave-Mime: <MIME 类型>
Content-Length: <字节数>

<原始字节流>
```

- 请求体是**裸字节流**,不是 multipart —— 避免额外编解码开销
- 服务器**流式写盘**,任何时候都不把整个文件读进内存(服务器内存有限)
- 成功 → `200 { "id": "...", "name": "...", "size": 123 }`,并向房间广播 `relay_file_added`

**下载**

```
GET /api/rooms/{code}/files/{id}?token=<token>
```

- 流式回传,带 `Content-Length`、`Content-Disposition: attachment; filename*=UTF-8''...`
- 支持 `Range` 请求(断点续传 / 大文件)

**删除**

```
DELETE /api/rooms/{code}/files/{id}
X-Dropwave-Token: <token>
```

只有上传者本人可删。成功后广播 `relay_file_removed`。

### 8.6 配额(服务器资源有限,必须硬限制)

| 环境变量 | 默认 | 含义 |
|---|---|---|
| `DROPWAVE_UPLOAD_DIR` | `./data/uploads` | 落盘目录 |
| `DROPWAVE_MAX_FILE` | 2 GiB | 单文件上限 |
| `DROPWAVE_MAX_ROOM` | 4 GiB | 单房间总量上限 |
| `DROPWAVE_MAX_TOTAL` | 20 GiB | 全局磁盘上限 |

超限返回 `413`,响应体说明是哪一项超了。**上传过程中**超限也要立即中断并删除半截文件,不能等写完再判断。

### 8.7 清理(不能有残留)

删除时机,缺一不可:

1. **房间销毁时** —— 最后一人离开、或 15 分钟 TTL 到期
2. **上传者主动删除** —— `DELETE` 接口
3. **进程启动时** —— 清空整个上传目录。上一次进程崩溃留下的孤儿文件只能在这里回收
4. **上传失败 / 连接中断** —— 删除写了一半的临时文件

文件名一律用服务器生成的随机 id,**绝不使用客户端提供的文件名做路径** ——
原始文件名只存在内存里的元数据中,随房间一起消失。

---
