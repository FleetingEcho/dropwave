# DropWave 部署镜像。
#
# 三段式:前端产物 → Rust release(rust-embed 在此把 web/dist 嵌进二进制)→ 极简运行时。
# 关键顺序:web/dist 必须在 `cargo build --release` 之前就位,
# 否则 build.rs 会写入占位 index.html,嵌进去的就是「前端尚未构建」那一页。

# ── 1. 前端 ──────────────────────────────────────────────────────────────
FROM docker.io/library/node:22-slim AS web

WORKDIR /web
# 先只拷贝 lockfile,依赖没变时这一层直接命中缓存
COPY web/package.json web/package-lock.json ./
RUN npm ci

COPY web/ ./

# 子路径部署时传入,例如 --build-arg DROPWAVE_BASE=/dropwave/
# (必须首尾都带 /)。默认根部署。反代负责剥前缀,服务端无感。
ARG DROPWAVE_BASE=/
ENV DROPWAVE_BASE=${DROPWAVE_BASE}
RUN npm run build


# ── 2. Rust ──────────────────────────────────────────────────────────────
FROM docker.io/library/rust:1.96-slim-trixie AS build

# ring 需要 C 工具链;slim 镜像不自带
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/ ./crates/
COPY --from=web /web/dist ./web/dist

# cache mount 让重复构建不必从零编译整棵依赖树(交叉模拟下尤其值钱)。
# 产物必须拷出 target/ —— cache mount 在 RUN 结束后就不在镜像层里了。
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked --bin dropwave \
 && cp /src/target/release/dropwave /usr/local/bin/dropwave


# ── 3. 运行时 ────────────────────────────────────────────────────────────
FROM docker.io/library/debian:trixie-slim AS runtime

# curl 只为 HEALTHCHECK 和排障;/healthz 打得通比「端口开着」是强得多的信号
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --create-home --home-dir /app dropwave

COPY --from=build /usr/local/bin/dropwave /usr/local/bin/dropwave

# 上传中转目录。进程启动时会 purge_all() 清空,所以这里放 volume 是为了
# 限制容器可写层膨胀,而不是为了持久化 —— 里面的文件本来就是短命的。
RUN install -d -o 10001 -g 10001 /data/uploads
VOLUME ["/data/uploads"]

USER 10001
WORKDIR /app

ENV DROPWAVE_ADDR=0.0.0.0:8080 \
    DROPWAVE_UPLOAD_DIR=/data/uploads \
    RUST_LOG=info

# 8080/tcp: HTTP + WebSocket 信令 + TURN-over-TCP(demux.rs 按首字节分流)
# 3478/udp: TURN 中继
EXPOSE 8080/tcp 3478/udp

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${DROPWAVE_ADDR##*:}/healthz" || exit 1

ENTRYPOINT ["/usr/local/bin/dropwave"]
