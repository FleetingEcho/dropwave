# DropWave

浏览器之间的点对点文件传输。默认走 WebRTC 直连(DTLS 端到端加密,服务器只负责
牵线),直连打不通时可以在房间里切到服务器中转。

协议规范见 [PROTOCOL.md](PROTOCOL.md)。

## 结构

```
crates/server/     Rust 服务端(axum + WebSocket 信令 + 内置 TURN + 中转 HTTP)
web/               前端(React 19 + vite + Tailwind 4)
deploy.sh          一键构建 + 打包 + 部署到远程
deploy/            部署配套:Caddy 配置、探测脚本
```

release 构建会用 `rust-embed` 把 `web/dist` 嵌进二进制,产出**单文件**服务端。

### 端口

| 端口 | 用途 |
|---|---|
| `8080/tcp` | HTTP + WebSocket 信令 + TURN-over-TCP(`demux.rs` 按首字节分流) |
| `3478/udp` | TURN 中继控制端口 |
| 临时 UDP 端口 | TURN 中继分配,由内核从 `ip_local_port_range` 里挑 |

---

## 架构

### 一句话

**服务器只负责牵线,不碰文件。** 它做四件事:发房间码、转发 WebRTC 信令、
下发 ICE 配置(含 TURN 短时效凭据)、托管前端静态资源。文件字节在两个浏览器
之间直接跑。只有两种情况字节才会经过服务器:直连失败退到 TURN 中继(**密文**,
服务器看不到内容),或者用户显式切到上传模式(**明文**落盘,房间关闭即删)。

```
        ┌──────────── 浏览器 A ────────────┐        ┌──────── 浏览器 B ────────┐
        │  UI (React)                      │        │                          │
        │   └── Engine  ← UI 只依赖这一层  │        │                          │
        │        ├── Signaling ────────────┼───┐    │                          │
        │        ├── PeerLink              │   │    │                          │
        │        │    ├── ctrl   ×1 ───────┼───┼────┼──► 元数据/控制(JSON)      │
        │        │    └── data-0..3 ×4 ────┼───┼────┼──► 文件分片(二进制)       │
        │        └── SendSession/RecvSession        │                          │
        │             ├── reader.worker    │   │    │      hash.worker         │
        │             └── sink (FSA/Blob)  │   │    │      sink → 磁盘          │
        └──────────────────────────────────┘   │    └──────────────────────────┘
                                               │ WebSocket 信令(仅 SDP/ICE)
                                    ┌──────────▼──────────┐
                                    │   DropWave 服务端    │
                                    │  单二进制,前端内嵌   │
                                    │  ┌────────────────┐ │
                                    │  │ demux 首字节分流│ │  ← 一个端口同时服务
                                    │  ├────────────────┤ │     HTTP 与 TURN
                                    │  │ signaling/room │ │
                                    │  │ turn(可选)     │ │  ← 直连失败时中继密文
                                    │  │ relay(可选)    │ │  ← 上传模式,明文落盘
                                    │  └────────────────┘ │
                                    └─────────────────────┘
```

### 服务端 `crates/server/src/`

| 模块 | 职责 |
|---|---|
| `main.rs` | 入口。启动即清空上传目录(回收上次崩溃的孤儿文件),拉起房间 TTL 回收任务 |
| `demux.rs` | **单端口复用**。peek 首字节分流:`0x16`=TLS、`0x00..=0x03`=STUN、其余=HTTP |
| `tcpmux.rs` | 把动态到达的多条 TCP 连接伪装成一个「UDP 式」`Conn` 喂给 `turn` crate |
| `framing.rs` | TURN over TCP 分帧。STUN 为 `20+len`,ChannelData 为 `4+len` **且补齐到 4 的倍数** |
| `turn.rs` | 内置 TURN 中继。凭据用 TURN REST 方案:用户名=过期时间戳,密码=HMAC-SHA1 |
| `ice.rs` | 下发 ICE 配置并签发短时效凭据(12 小时)。STUN 永远排在 TURN 前面,直连优先 |
| `signaling.rs` | WebSocket 信令。每连接一读一写两个任务,30s 无入站帧发 ping,90s 判死 |
| `room.rs` | 房间。`DashMap<房间码, Room>` 分片锁,**绝不跨 await 持锁** |
| `relay.rs` | 上传中转。全程流式,配额边写边算 |
| `proto.rs` | 协议类型,与 `web/src/core/types.ts` 一一对应 |
| `assets.rs` | `rust-embed` 嵌入前端。`/assets/*` 强缓存一年,`index.html` 每次校验 |

几个不显然的设计:

- **`demux` 为什么只看首字节、不看 ChannelData**:ChannelData 首字节是
  `0x40..=0x7F`,和 ASCII 大写字母完全重叠(`G`=0x47、`H`=0x48、`D`=0x44),
  按 TURN 处理会让 `GET`/`HEAD`/`DELETE` 全部误判、网站直接打不开。
  不需要看:TURN 连接的第一条消息必然是 STUN Allocate,ChannelData 只在分配
  建立之后才出现,那时连接已归属 TURN,后续字节交给 `tcpmux` 的分帧器。
- **房间码去混淆**:32 字母表剔除了 `0/O/1/I/L`,6 位,最多 8 人,
  15 分钟无人即销毁;信令限流 30 秒 20 条。
- **中转的文件名安全**:客户端文件名**绝不参与路径构造**。磁盘上一律是服务器
  生成的 32 位 hex id,原始文件名只作为内存元数据存在。

### 前端 `web/src/core/`

分层严格:**UI 只依赖 `Engine` 接口**,内部实现完全不可见(所以 `?mock=1`
能整体换掉引擎来调 UI)。

| 模块 | 职责 |
|---|---|
| `engine.ts` | 门面。把信令、协商、传输调度组装成 `Engine` 接口 |
| `signaling.ts` | WS 客户端。指数退避重连(500ms → 30s 封顶),重连后自动重回房间 |
| `peer.ts` | **Perfect Negotiation**。polite 角色由 PeerId 字典序决定,两端各自算出同一结论,无需协商 |
| `transfer.ts` | 发送/接收会话。文件级串行:`file_start → 帧流 → hash → 等 file_verified → 下一个` |
| `protocol.ts` | 12 字节小端帧头:`fileId u32 / chunkIndex u32 / flags u32` |
| `queue.ts` | 批次队列。纯状态机 |
| `reorder.ts` | 乱序重组滑动窗口 |
| `flow.ts` | 背压状态机、速率计、进度节流。全部不依赖浏览器 API,可直接单测 |
| `sink.ts` | 落盘抽象:FSA 流式写盘 / Blob 内存兜底 |
| `relay.ts` | 上传模式的 HTTP 客户端 |
| `base-path.ts` | 子路径部署前缀 |

配套两个 Worker:`reader.worker`(切片)、`hash.worker`(增量 BLAKE3,来自 `hash-wasm`)。

关键取舍:

- **每「接收方 × 批次」一个独立 reader worker**。一发多收时,慢接收方的背压
  只暂停它自己的 worker,不影响快接收方的读取游标。共用 worker 就得在内部为
  每个 peer 维护独立游标和门闩,复杂度更高而收益为零 —— 切片是 IO 密集,不是
  CPU 瓶颈。
- **4 条数据通道 + 静态分配**。分片按 `chunkIndex % 4` 固定分到某条通道。通道
  内部 ordered,但**通道之间无顺序保证**,所以分片会乱序到达。落盘不受影响
  (FSA 支持按 position 随机写),但 BLAKE3 是流式哈希,必须按字节序喂入 ——
  这就是 `reorder.ts` 存在的原因。
- **重组窗口有内存上限**。缓存「已到达但前面有空洞」的分片,32 MiB 封顶。
  超限后进入 degraded:丢弃缓存、停止增量哈希,由 `hash.worker` 降级为
  「写完 close() 再把文件整体回读一遍算哈希」。慢一点,但内存恒定且结果正确。
  不设上限的话,传 10 GB 文件遇到一条慢通道就会 OOM —— 宁可偶尔慢,不要可能崩。
- **发送方向按 peer 串行**。帧头只有 12 字节、不含 `batchId`,同一 peer 同一方向
  并发两个批次时 `fileId` 会从 0 重复、无法归属。所以同一时刻只允许一个活跃批次。
  注意这**只约束单个 peer 的发送方向**:A→B 传的同时 B→A 照样能传,广播时慢 peer
  也挡不住快 peer。
- **进度不走 React**。`batch:progress` 是 10Hz,进 zustand 会让整棵传输列表每秒
  重渲染 10 次。高频数值走 `lib/progress-bus.ts`,组件订阅后直接写 DOM
  (`style` / `textContent`),整个传输过程中 `TransferRow` 一次都不重渲染。
  zustand 只放**结构性**状态(房间、成员、条目增删与状态迁移)。

### 关键常量

| 常量 | 值 | 位置 |
|---|---|---|
| 分片大小 | 64 KiB | `core/types.ts` |
| 数据通道数 | 4 | 同上 |
| 背压高/低水位 | 16 MiB / 4 MiB | 同上 |
| 进度上报频率 | 10 Hz | 同上 |
| 重组窗口上限 | 32 MiB | `core/reorder.ts` |
| 房间人数上限 | 8 | `room.rs` |
| 房间 TTL | 15 分钟 | 同上 |
| 信令限流 | 30 秒 20 条 | 同上 |
| TURN 凭据有效期 | 12 小时 | `ice.rs` |

---

## 本地开发

```bash
# 后端(默认监听 0.0.0.0:8080)
cargo run

# 前端(另开一个终端;dev 服务器把 /ws 代理到 127.0.0.1:8080)
cd web && npm install && npm run dev
```

前端 dev 走 `http://localhost:5173`。`?mock=1` 可以切到假引擎,不需要真的连服务器
就能调 UI。

```bash
cd web
npm run typecheck    # tsc -b --noEmit
npm test             # vitest
cargo test           # 服务端单测 + 集成测试
```

---

## 部署

以下是当前生产环境的实际部署方式:本机(Apple Silicon / podman)交叉构建
`linux/amd64` 镜像 → 传到 Ubuntu server(docker)→ host 网络运行 →
已有的 Caddy 容器按子路径反代。

### 0. 准备凭据

```bash
cp .env.example .env   # 然后填入真实值
```

`.env` 已被 `.gitignore` 排除,**绝不要提交**。字段说明见 `.env.example`。
含 `$` `!` 的值必须用单引号,否则 `source` 时会被 shell 展开。

`./deploy.sh` 会自己读 `.env`,**不需要**你先 `source` —— 所以在 fish 里也能直接跑。

下面只有两处是手工命令(第 1 步免密、第 3 步 Caddy),它们里的 `$DEPLOY_HOST`
之类需要你自己替换,或者先在 bash 里载入:

```bash
set -a; source .env; set +a   # bash / zsh;fish 不适用
```

### 1. 一次性:配置免密登录

```bash
ssh-copy-id -o StrictHostKeyChecking=accept-new "$DEPLOY_USER@$DEPLOY_HOST"
```

配好之后日常部署就不需要密码了。`.env` 里的 `DEPLOY_PASSWORD` 只是备用。

### 2. 一次性:服务器端初始化

```bash
./deploy.sh --setup
```

它会创建远程目录、上传 `compose.yaml`、写入服务器端的运行时 `.env`
(与本机那份是两回事,只放服务进程要用的变量,权限 600),并配置防火墙:

```
ufw allow from 172.18.0.0/16 to any port 8080 proto tcp   # 只对 Caddy 网段开放
ufw allow 3478/udp                                        # TURN 控制端口
ufw allow <临时端口范围>/udp                               # TURN 中继分配
```

临时端口范围从远程的 `/proc/sys/net/ipv4/ip_local_port_range` 现读,不写死。
**不放行这一段的话,TURN 握手会成功但数据不通** —— 这是最难查的一类故障。

TURN 密钥用 `openssl rand -hex 32` 生成后填进 `.env`。缺密钥或公网 IP 时服务会
降级成纯 STUN 并打日志说明,不会启动失败。

### 3. 一次性:Caddy

`deploy/Caddyfile.snippet` 是服务器上 Caddyfile 的完整副本。

```bash
scp deploy/Caddyfile.snippet \
  "$DEPLOY_USER@$DEPLOY_HOST:/opt/tanwords/deploy/caddy/Caddyfile"

# 先校验再热加载 —— 用 reload 而不是重启容器,同机的其它服务零停机
ssh "$DEPLOY_USER@$DEPLOY_HOST" '
docker exec tanwords-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile &&
docker exec tanwords-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile'
```

改之前先备份:`cp Caddyfile Caddyfile.bak.$(date +%Y%m%d-%H%M%S)`。

### 4. 每次发布

```bash
./deploy.sh
```

构建 → 打包 → 传输 → 滚动重启 → 等健康检查 → 验收,一条命令走完。
脚本自己读 `.env`,**不需要**先 `source`(所以在 fish 里也能直接跑)。

| 参数 | 用途 |
|---|---|
| (无) | 全流程 |
| `--skip-build` | 跳过构建,直接传现有镜像。改了 `compose.yaml`/Caddy 时用 |
| `--build-only` | 只构建,不碰远程 |
| `--verify` | 只跑验收,什么都不改 |
| `--setup` | 首次部署:初始化远程目录、`.env`、防火墙(即上面第 2 步) |

脚本内部做的几件事,手工执行时容易漏:

- `--platform linux/amd64`,并在构建后**校验产物架构确实是 amd64** —— 忘了这个
  会传上去一个跑不起来的 arm64 镜像。
- podman 的 `--format docker`:OCI 格式不支持 `HEALTHCHECK`。
- `podman save` 出来的仓库名带 `localhost/` 前缀,docker 侧要重新打标。
- 重启后轮询 `docker inspect` 的健康状态,30 秒不 healthy 就打印容器日志并退出非零。

中转目录在进程启动时会被 `purge_all()` 清空,升级不需要手动清理残留文件。

### 5. 验收

`./deploy.sh` 结尾会自动跑,也可以单独执行 `./deploy.sh --verify`:

```
▸ 验收 https://<你的服务器>/dropwave
  ✓ 健康检查 → ok
  ✓ SPA 路由回落 → 200
  ✓ WebSocket 升级 → 101
  ✓ TURN 可达 (STUN Binding Success —— 服务器看到我的地址是 …)
```

WebSocket 那项必须强制 HTTP/1.1 —— HTTP/2 上 `Upgrade` 是另一套机制(RFC 8441
的 extended CONNECT),直接发 `Upgrade:` 头会返回 400。浏览器做 WebSocket 时会
自动用 HTTP/1.1,所以这只是命令行探测的坑,不是缺陷。

还有一个更深的探针,走完整信令握手确认 ICE 配置真的下发到客户端:

```bash
python3 deploy/ws_probe.py
```

最后在浏览器里开两个标签页建房 + 加入传文件。想确认 TURN 真在工作,看控制台
ICE 候选里有没有 `typ relay`。

---

## 部署上的三个关键约束

### 容器必须用 host 网络

`crates/server/src/turn.rs` 的中继地址生成器用 `address: "0.0.0.0"`,每次分配由内核
挑一个临时 UDP 端口。bridge 网络下这些端口没有 `-p` 发布规则,中继流量进不来。
症状很具魅惑性:**TURN 日志显示启动成功、凭据校验也通过,但中继候选永远不通**。

代价是 `ports:` 段失效,端口暴露完全由 ufw 决定;而且 Caddy 容器不能用 `127.0.0.1`
找到本服务(那是它自己的回环),必须走 bridge 网关 IP。

### 子路径部署靠反代剥前缀

生产环境没有域名、根路径已被别的服务占用,所以挂在 `/dropwave` 下。Caddy 的
`handle_path /dropwave/*` 会剥掉前缀再转发,**服务端始终按根路径提供服务,Rust
代码零改动**。前缀只存在于两处:

1. 前端构建产物 —— `vite build` 时的 `DROPWAVE_BASE`
2. `deploy/Caddyfile.snippet` 的 `handle_path`

前端侧由 `web/src/core/base-path.ts` 统一处理:从 `import.meta.env.BASE_URL` 推导
`BASE_PATH`,`withBase()` 给 `/ws` 和 `/api/rooms` 加前缀。根部署时 `BASE_URL` 是
`/`,归一化成空串,拼接结果与改造前逐字节相同。

### TURN over TCP 目前拿不到

服务端做了 TURN/TCP(`demux.rs` 分流 + `tcpmux.rs`),但 `ice.rs` 下发给客户端的
只有 `turn:{ip}:{port}?transport=udp`,没有 `?transport=tcp` 那条,客户端因此永远
不会走 TCP 中继 —— **「企业防火墙封 UDP 时靠端口复用穿透」这个能力还没生效**。
要补的话,在 `ice_servers()` 里追加一条指向 HTTP 复用端口(不是 3478)的 tcp URL。

---

## 排障

| 现象 | 排查方向 |
|---|---|
| 页面显示「前端尚未构建」 | 镜像构建时 web 阶段产物没进去;检查 `.dockerignore` 是否误排除了 `web/src` |
| 资源 404、页面白屏 | 构建时漏了 `--build-arg DROPWAVE_BASE=...`,产物引用了 `/assets/…` 而非 `/dropwave/assets/…` |
| 502 | `docker logs dropwave`;确认 ufw 那条 bridge 网段 → 8080 的规则还在;确认网关 IP 没变 |
| WS 连不上,控制台 1006 | 先用上面带 `--http1.1` 的命令确认是否 101;再看 Caddy 日志 |
| 能建房但传不了大文件 | `relay.rs` 的配额环境变量(见 `compose.yaml`);磁盘是否写满 |
| 严格 NAT 下连不通 | ICE 候选里没有 `typ relay` → 跑 `./deploy.sh --verify`;检查 UDP 3478 与临时端口范围;确认 `DROPWAVE_PUBLIC_IP` 正确 |
| 选目录时 Chrome 报「contains system files」 | Chrome 的 File System Access 路径黑名单,家目录本身、`~/Library`、`/Applications`、外接盘都在内。换一个普通子目录 |
| 反代所在的 docker 网络被重建后 502 | `docker network inspect <net>` 看新网关 IP,同步改 Caddyfile 和 ufw 规则 |
