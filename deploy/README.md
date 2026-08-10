# DropWave 部署手册

已部署到 `66.42.65.52`,访问地址 **https://66.42.65.52/dropwave/** 。

形态:本机(macOS / Apple Silicon / podman)构建 `linux/amd64` 镜像 →
`docker load` 到 Ubuntu server → host 网络运行 → 已有的 Caddy 容器按子路径反代。

---

## 0. 这台机器的既有拓扑(部署前勘察所得)

| 项 | 实际 |
|---|---|
| OS / 架构 | Ubuntu 24.04.4 LTS / x86_64 |
| CPU / 内存 | **1 vCPU / 955Mi**(另有 2.3Gi swap) |
| 磁盘 | 23G,已用 40% |
| Caddy | **不是 systemd 服务,而是容器 `tanwords-caddy-1`**,独占 80/443 |
| Caddy 网络 | bridge `tanwords_default`,`172.18.0.0/16`,网关 `172.18.0.1` |
| 既有服务 | `tanwords-app-1`,占用根路径 `https://66.42.65.52/` |
| 域名 | **没有**。Caddy 用 Let's Encrypt 的 IP 证书(shortlived profile) |

## 1. 三个决定部署形态的约束

### 1.1 为什么是 `/dropwave` 子路径而不是子域名

这台机器没有域名,`https://66.42.65.52/` 根路径已经归 tanwords。所以
DropWave 只能挂子路径。

好在 Caddy 的 `handle_path /dropwave/*` 会**剥掉前缀**再转发,后端因此
始终按根路径提供服务 —— **服务端 Rust 代码零改动**。前缀只存在于两处:

1. 前端构建产物:`vite build` 时 `DROPWAVE_BASE=/dropwave/`
2. `deploy/Caddyfile.snippet` 里的 `handle_path`

前端侧靠 `web/src/core/base-path.ts` 统一处理:从 `import.meta.env.BASE_URL`
推出 `BASE_PATH`,`withBase()` 给 `/ws` 和 `/api/rooms` 加前缀。根部署时
`BASE_URL` 是 `/`,归一化成空串,拼接结果与改造前逐字节相同 —— 所以既有
单测一个都不用改。

### 1.2 为什么容器必须用 host 网络

`crates/server/src/turn.rs:77` 的中继地址生成器是:

```rust
RelayAddressGeneratorStatic {
    relay_address: cfg.public_ip,
    address: "0.0.0.0".to_owned(),  // ← 内核挑临时端口
    ...
}
```

每次 TURN 分配,内核从临时端口范围里挑一个 UDP 端口。bridge 网络下这些
端口没有 `-p` 发布规则,中继流量进不来。症状很具魅惑性:**TURN 日志显示
启动成功、凭据校验也通过,但中继候选永远不通**。

代价:host 网络下 `ports:` 段失效,端口暴露完全由 ufw 决定;而且 Caddy
容器不能用 `127.0.0.1` 找到本服务(那是它自己的回环),必须走网关
`172.18.0.1`。所以 `DROPWAVE_ADDR` 绑的是 `0.0.0.0:8080`,对外隔离交给 ufw。

### 1.3 TURN over TCP 目前是拿不到的

服务端做了 TURN/TCP(`demux.rs` 在 8080 上按首字节分流,`tcpmux.rs` 喂给
TURN),但 `ice.rs:52` 下发给客户端的只有:

```rust
urls: vec![format!("turn:{}:{}?transport=udp", cfg.public_ip, cfg.port)],
```

没有 `?transport=tcp` 那一条,客户端因此永远不会走 TCP 中继。也就是说
**「企业防火墙封 UDP 时靠端口复用穿透」这个能力现在没生效**。要补的话,
在 `ice_servers()` 里追加一条指向 HTTP 复用端口(不是 3478)的 tcp URL。

---

## 2. 重新构建并发布(升级流程)

```bash
# 1) 本机构建。--build-arg 决定前端的基路径,必须首尾都带 /
podman build --platform linux/amd64 --format docker \
  --build-arg DROPWAVE_BASE=/dropwave/ -t dropwave:latest .

# 2) 直传到服务器(无 registry)
podman save dropwave:latest | gzip | \
  ssh root@66.42.65.52 'gunzip | docker load'

# 3) podman 会带 localhost/ 前缀,docker 侧要重新打标
ssh root@66.42.65.52 'docker tag localhost/dropwave:latest dropwave:latest \
  && docker rmi localhost/dropwave:latest'

# 4) 滚动重启
ssh root@66.42.65.52 'cd /opt/dropwave && docker compose up -d'
```

- `--platform linux/amd64`:本机 Apple Silicon → 服务器 x86_64,走 QEMU 模拟。
  首次全量编译约 10~25 分钟;Dockerfile 的 cache mount 让后续重建只需几分钟。
- `--format docker`:OCI 格式不支持 `HEALTHCHECK`。
- 中转目录在进程启动时会被 `purge_all()` 清空(`main.rs`),升级不需要手动清理。

## 3. 服务器上的文件

```
/opt/dropwave/compose.yaml          # 本仓库 compose.yaml 的副本
/opt/dropwave/.env                  # TURN 密钥 + 公网 IP,chmod 600
/opt/tanwords/deploy/caddy/Caddyfile        # 已加入 dropwave 段
/opt/tanwords/deploy/caddy/Caddyfile.bak.*  # 改动前的备份
```

`.env` 内容(密钥由 `openssl rand -hex 32` 生成):

```
DROPWAVE_TURN_SECRET=<64 位十六进制>
DROPWAVE_PUBLIC_IP=66.42.65.52
```

## 4. 防火墙(已配置)

```bash
ufw allow from 172.18.0.0/16 to any port 8080 proto tcp   # 只允许 Caddy 容器
ufw allow 3478/udp                                        # TURN 控制端口
ufw allow 32768:60999/udp                                 # TURN 中继临时端口
```

8080 **不对公网开放** —— 已从外部验证连接超时。临时端口范围取自
`/proc/sys/net/ipv4/ip_local_port_range`,若内核参数被改,这条规则要跟着改。

## 5. Caddy 改动

`deploy/Caddyfile.snippet` 就是服务器上 Caddyfile 的完整副本。应用方式:

```bash
scp deploy/Caddyfile.snippet root@66.42.65.52:/opt/tanwords/deploy/caddy/Caddyfile
ssh root@66.42.65.52 'docker exec tanwords-caddy-1 caddy validate \
  --config /etc/caddy/Caddyfile --adapter caddyfile'
ssh root@66.42.65.52 'docker exec tanwords-caddy-1 caddy reload \
  --config /etc/caddy/Caddyfile --adapter caddyfile'
```

用 `caddy reload` 而不是重启容器 —— **tanwords 零停机**。改动前务必先备份。

## 6. 验收(部署时已全部通过)

```bash
# 前缀剥离:/dropwave/healthz → 后端 /healthz
curl https://66.42.65.52/dropwave/healthz            # → ok

# 裸路径重定向
curl -o /dev/null -w '%{http_code} %{redirect_url}\n' https://66.42.65.52/dropwave
# → 302 https://66.42.65.52/dropwave/

# SPA 路由回落
curl -o /dev/null -w '%{http_code}\n' https://66.42.65.52/dropwave/room/ABC123   # → 200

# WebSocket(必须 --http1.1;HTTP/2 上 Upgrade 是另一套机制,会返回 400)
curl --http1.1 -o /dev/null -w '%{http_code}\n' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  https://66.42.65.52/dropwave/ws                   # → 101

# TURN 公网可达性(STUN Binding Request)
python3 deploy/stun_probe.py 66.42.65.52 3478       # → Binding Success

# 完整信令握手 + ICE 下发
python3 deploy/ws_probe.py                          # → TURN 已下发且带短时效凭据
```

浏览器打开 https://66.42.65.52/dropwave/ ,开两个标签页建房 + 加入传文件。
确认 TURN 真在工作:控制台看 ICE 候选里有没有 `typ relay`。

## 7. 资源占用实测

| 容器 | 内存 | 上限 |
|---|---|---|
| dropwave | **1.07 MiB**(空载) | 256 MiB |
| tanwords-app-1 | 129.9 MiB | — |
| tanwords-caddy-1 | 18.7 MiB | — |

DropWave 空载几乎不占内存。`compose.yaml` 里设了 `mem_limit: 256m` /
`cpus: 0.75`,防止中转上传的突发流量把 tanwords 挤 OOM。

配额也收紧了(磁盘与 tanwords 共用,只剩 14G):单文件 2 GiB、单房间
4 GiB、全局 8 GiB。

## 8. 排障

| 现象 | 排查方向 |
|---|---|
| 页面显示「前端尚未构建」 | 镜像构建时 web 阶段产物没进去;检查 `.dockerignore` 是否误排除了 `web/src` |
| 资源 404、页面白屏 | 构建时漏了 `--build-arg DROPWAVE_BASE=/dropwave/`,产物引用了 `/assets/…` 而非 `/dropwave/assets/…` |
| `/dropwave/` 502 | `docker logs dropwave`;确认 ufw 那条 `172.18.0.0/16 → 8080` 还在;确认网关仍是 172.18.0.1 |
| WS 连不上,控制台 1006 | 先用上面的 `--http1.1` 命令确认是否 101;再看 Caddy 日志 |
| 能建房但传不了大文件 | `relay.rs` 的配额环境变量(见 compose.yaml);磁盘是否写满 |
| 严格 NAT 下连不通 | ICE 候选里没有 `typ relay` → 跑 `stun_probe.py`;检查 UDP 3478 与临时端口范围;确认 `DROPWAVE_PUBLIC_IP` 正确 |
| tanwords 网络被重建后 502 | `docker network inspect tanwords_default` 看新网关 IP,同步改 Caddyfile 和 ufw 规则 |
