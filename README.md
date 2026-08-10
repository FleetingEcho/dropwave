# DropWave

浏览器之间的点对点文件传输。默认走 WebRTC 直连(DTLS 端到端加密,服务器只负责
牵线),直连打不通时可以在房间里切到服务器中转。

- 协议规范:[PROTOCOL.md](PROTOCOL.md)
- 开发计划:[PLAN.md](PLAN.md)

## 结构

```
crates/server/     Rust 服务端(axum + WebSocket 信令 + 内置 TURN + 中转 HTTP)
web/               前端(React 19 + vite + Tailwind 4)
deploy/            部署配套:Caddy 配置、验收脚本
```

release 构建会用 `rust-embed` 把 `web/dist` 嵌进二进制,产出**单文件**服务端。

### 端口

| 端口 | 用途 |
|---|---|
| `8080/tcp` | HTTP + WebSocket 信令 + TURN-over-TCP(`demux.rs` 按首字节分流) |
| `3478/udp` | TURN 中继控制端口 |
| 临时 UDP 端口 | TURN 中继分配,由内核从 `ip_local_port_range` 里挑 |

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

后面的命令都是 **bash / zsh** 语法,并假设你已经把 `.env` 载入环境:

```bash
set -a; source .env; set +a
```

fish 用户注意:上面这行和后文的 `${VAR%/}` 都不是 fish 语法。要么用
`bash -c '...'` 包一层,要么用:

```fish
for line in (grep -v '^#' .env | grep -v '^$')
    set -x (string split -m1 '=' $line)
end
```

### 1. 一次性:配置免密登录

```bash
ssh-copy-id -o StrictHostKeyChecking=accept-new "$DEPLOY_USER@$DEPLOY_HOST"
```

配好之后日常部署就不需要密码了。`.env` 里的 `DEPLOY_PASSWORD` 只是备用。

### 2. 一次性:服务器端初始化

```bash
ssh "$DEPLOY_USER@$DEPLOY_HOST" "mkdir -p $DEPLOY_PATH"
scp compose.yaml "$DEPLOY_USER@$DEPLOY_HOST:$DEPLOY_PATH/compose.yaml"

# 服务器上的运行时 .env(与本机那份是两回事,只放服务进程要用的变量)
ssh "$DEPLOY_USER@$DEPLOY_HOST" "cat > $DEPLOY_PATH/.env <<EOF
DROPWAVE_TURN_SECRET=$DROPWAVE_TURN_SECRET
DROPWAVE_PUBLIC_IP=$DROPWAVE_PUBLIC_IP
EOF
chmod 600 $DEPLOY_PATH/.env"
```

TURN 密钥用 `openssl rand -hex 32` 生成。缺密钥或公网 IP 时服务会降级成纯 STUN
并打日志说明,不会启动失败。

### 3. 一次性:防火墙

```bash
ssh "$DEPLOY_USER@$DEPLOY_HOST" '
# 只允许 Caddy 容器所在的 bridge 网段访问,8080 不对公网开放
ufw allow from 172.18.0.0/16 to any port 8080 proto tcp comment "DropWave <- Caddy"
ufw allow 3478/udp comment "DropWave TURN"
# TURN 中继分配用的临时端口。不放行的话握手成功但数据不通
ufw allow 32768:60999/udp comment "DropWave TURN relay"
'
```

临时端口范围以 `cat /proc/sys/net/ipv4/ip_local_port_range` 的实际值为准。

### 4. 一次性:Caddy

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

### 5. 每次发布

```bash
# 构建。--build-arg 决定前端基路径,必须首尾都带 /
podman build --platform linux/amd64 --format docker \
  --build-arg DROPWAVE_BASE="$DROPWAVE_BASE" -t dropwave:latest .

# 直传(无 registry)
podman save dropwave:latest | gzip | \
  ssh "$DEPLOY_USER@$DEPLOY_HOST" 'gunzip | docker load'

# podman 会带 localhost/ 前缀,docker 侧要重新打标
ssh "$DEPLOY_USER@$DEPLOY_HOST" '
docker tag localhost/dropwave:latest dropwave:latest &&
docker rmi localhost/dropwave:latest'

# 滚动重启
ssh "$DEPLOY_USER@$DEPLOY_HOST" "cd $DEPLOY_PATH && docker compose up -d"
```

- `--platform linux/amd64`:Apple Silicon → x86_64 走 QEMU 模拟。首次全量编译约
  10~25 分钟;Dockerfile 里的 cache mount 让后续重建只需几分钟(只重编本项目 crate)。
- `--format docker`:OCI 格式不支持 `HEALTHCHECK`。
- 中转目录在进程启动时会被 `purge_all()` 清空,升级不需要手动清理残留文件。

### 6. 验收

```bash
BASE="https://$DROPWAVE_PUBLIC_IP${DROPWAVE_BASE%/}"

curl "$BASE/healthz"                                    # → ok
curl -o /dev/null -w '%{http_code}\n' "$BASE/room/ABC"  # → 200(SPA 回落)

# WebSocket 必须加 --http1.1:HTTP/2 上 Upgrade 是另一套机制,会返回 400
curl --http1.1 -o /dev/null -w '%{http_code}\n' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  "$BASE/ws"                                            # → 101

python3 deploy/stun_probe.py "$DROPWAVE_PUBLIC_IP" 3478 # TURN 公网可达性
python3 deploy/ws_probe.py                              # 完整信令握手 + ICE 下发
```

浏览器里开两个标签页建房 + 加入传文件。想确认 TURN 真在工作,看控制台 ICE 候选
里有没有 `typ relay`。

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
| 严格 NAT 下连不通 | ICE 候选里没有 `typ relay` → 跑 `stun_probe.py`;检查 UDP 3478 与临时端口范围;确认 `DROPWAVE_PUBLIC_IP` 正确 |
| 选目录时 Chrome 报「contains system files」 | Chrome 的 File System Access 路径黑名单,家目录本身、`~/Library`、`/Applications`、外接盘都在内。换一个普通子目录 |
| 反代所在的 docker 网络被重建后 502 | `docker network inspect <net>` 看新网关 IP,同步改 Caddyfile 和 ufw 规则 |
