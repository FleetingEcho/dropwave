#!/usr/bin/env bash
#
# 一键构建 → 打包 → 部署到远程机器。
#
#   ./deploy.sh              构建 + 传输 + 重启 + 验收(默认全流程)
#   ./deploy.sh --skip-build 跳过构建,直接传现有镜像(改了 compose/Caddy 时用)
#   ./deploy.sh --build-only 只构建,不碰远程
#   ./deploy.sh --verify     只跑验收,什么都不改
#   ./deploy.sh --setup      首次部署:初始化远程目录、.env、防火墙、Caddy
#
# 配置全部来自 .env(见 .env.example)。这个脚本是 bash,不是 fish ——
# 用 ./deploy.sh 执行即可,不需要先 source 任何东西。

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

# ─────────────────────────── 输出 ───────────────────────────
if [[ -t 1 ]]; then
    B=$'\033[1m'; DIM=$'\033[2m'; R=$'\033[31m'; G=$'\033[32m'; Y=$'\033[33m'; N=$'\033[0m'
else
    B=''; DIM=''; R=''; G=''; Y=''; N=''
fi

step() { printf '\n%s▸ %s%s\n' "$B" "$*" "$N"; }
ok()   { printf '%s  ✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s  !%s %s\n' "$Y" "$N" "$*"; }
die()  { printf '%s  ✗ %s%s\n' "$R" "$*" "$N" >&2; exit 1; }

# ─────────────────────────── 配置 ───────────────────────────
[[ -f .env ]] || die "缺少 .env。先执行:cp .env.example .env 然后填入真实值"

# set -a 让 source 进来的变量自动导出,子进程(ssh/podman)才看得到
set -a
# shellcheck disable=SC1091
source .env
set +a

: "${DEPLOY_HOST:?.env 里缺少 DEPLOY_HOST}"
: "${DEPLOY_USER:?.env 里缺少 DEPLOY_USER}"
: "${DEPLOY_PATH:=/opt/dropwave}"
: "${DROPWAVE_BASE:=/}"
: "${DROPWAVE_PUBLIC_IP:=$DEPLOY_HOST}"

IMAGE=dropwave:latest
PLATFORM=linux/amd64
SSH=(ssh -o BatchMode=yes "${DEPLOY_USER}@${DEPLOY_HOST}")

# 容器引擎:本机习惯用 podman,没有就退回 docker
if command -v podman >/dev/null 2>&1; then
    ENGINE=podman
elif command -v docker >/dev/null 2>&1; then
    ENGINE=docker
else
    die "本机既没有 podman 也没有 docker"
fi

# ─────────────────────────── 参数 ───────────────────────────
DO_BUILD=1 DO_PUSH=1 DO_VERIFY=1 DO_SETUP=0
case "${1:-}" in
    --skip-build) DO_BUILD=0 ;;
    --build-only) DO_PUSH=0; DO_VERIFY=0 ;;
    --verify)     DO_BUILD=0; DO_PUSH=0 ;;
    --setup)      DO_SETUP=1; DO_BUILD=0; DO_PUSH=0; DO_VERIFY=0 ;;
    --help|-h)    sed -n '3,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    "")           ;;
    *)            die "未知参数:$1(用 --help 看用法)" ;;
esac

printf '%s部署目标%s %s@%s:%s  基路径 %s  引擎 %s\n' \
    "$DIM" "$N" "$DEPLOY_USER" "$DEPLOY_HOST" "$DEPLOY_PATH" "$DROPWAVE_BASE" "$ENGINE"

# ─────────────────────────── 连通性 ───────────────────────────
if (( DO_PUSH || DO_SETUP )); then
    step "检查免密登录"
    "${SSH[@]}" true 2>/dev/null \
        || die "SSH 免密登录失败。先执行:ssh-copy-id ${DEPLOY_USER}@${DEPLOY_HOST}"
    ok "可以免密登录 ${DEPLOY_HOST}"
fi

# ─────────────────────────── 首次初始化 ───────────────────────────
if (( DO_SETUP )); then
    : "${DROPWAVE_TURN_SECRET:?--setup 需要 .env 里有 DROPWAVE_TURN_SECRET}"

    step "初始化远程目录与运行时 .env"
    "${SSH[@]}" "mkdir -p '$DEPLOY_PATH'"
    scp -q -o BatchMode=yes compose.yaml "${DEPLOY_USER}@${DEPLOY_HOST}:${DEPLOY_PATH}/compose.yaml"
    # 用 stdin 传密钥,避免出现在远程的进程表/history 里
    printf 'DROPWAVE_TURN_SECRET=%s\nDROPWAVE_PUBLIC_IP=%s\n' \
        "$DROPWAVE_TURN_SECRET" "$DROPWAVE_PUBLIC_IP" \
        | "${SSH[@]}" "cat > '$DEPLOY_PATH/.env' && chmod 600 '$DEPLOY_PATH/.env'"
    ok "已写入 ${DEPLOY_PATH}/{compose.yaml,.env}"

    step "配置防火墙"
    "${SSH[@]}" '
        set -e
        ufw allow from 172.18.0.0/16 to any port 8080 proto tcp comment "DropWave <- Caddy" >/dev/null
        ufw allow 3478/udp comment "DropWave TURN" >/dev/null
        range=$(cat /proc/sys/net/ipv4/ip_local_port_range | tr "\t" ":")
        ufw allow "${range}/udp" comment "DropWave TURN relay" >/dev/null
        echo "  临时端口范围: ${range}"
    '
    ok "防火墙规则已就位(8080 只对 Caddy 所在网段开放)"

    warn "Caddy 需要手动接:见 README「一次性:Caddy」一节"
    warn "接好后再跑一次 ./deploy.sh 完成首次发布"
    exit 0
fi

# ─────────────────────────── 构建 ───────────────────────────
if (( DO_BUILD )); then
    step "构建镜像($PLATFORM,基路径 $DROPWAVE_BASE)"
    printf '%s  交叉编译走 QEMU,首次约 10~25 分钟;有缓存时只重编本项目 crate%s\n' "$DIM" "$N"

    build_args=(--platform "$PLATFORM" --build-arg "DROPWAVE_BASE=$DROPWAVE_BASE" -t "$IMAGE" .)
    # OCI 格式不支持 HEALTHCHECK,podman 需显式指定 docker 格式
    [[ $ENGINE == podman ]] && build_args=(--format docker "${build_args[@]}")

    "$ENGINE" build "${build_args[@]}"

    arch=$("$ENGINE" image inspect "$IMAGE" --format '{{.Architecture}}')
    [[ $arch == amd64 ]] || die "构建出来的是 $arch,不是 amd64 —— --platform 没生效"
    ok "镜像就绪($arch)"
fi

# ─────────────────────────── 传输 + 重启 ───────────────────────────
if (( DO_PUSH )); then
    step "传输镜像到 ${DEPLOY_HOST}"
    "$ENGINE" save "$IMAGE" | gzip -6 | "${SSH[@]}" 'gunzip | docker load'
    ok "镜像已载入远程 docker"

    step "重新打标并滚动重启"
    # podman save 出来的仓库名带 localhost/ 前缀,docker 侧要正过来
    "${SSH[@]}" "
        set -e
        if docker image inspect localhost/$IMAGE >/dev/null 2>&1; then
            docker tag localhost/$IMAGE $IMAGE
            docker rmi localhost/$IMAGE >/dev/null
        fi
        cd '$DEPLOY_PATH' && docker compose up -d
    "

    step "等待健康检查"
    for i in {1..30}; do
        status=$("${SSH[@]}" "docker inspect dropwave --format '{{.State.Health.Status}}' 2>/dev/null" || echo unknown)
        [[ $status == healthy ]] && { ok "容器 healthy"; break; }
        [[ $i == 30 ]] && {
            "${SSH[@]}" 'docker logs --tail 30 dropwave' || true
            die "30 秒内没到 healthy(当前:$status)"
        }
        sleep 1
    done

    "${SSH[@]}" 'docker logs --tail 3 dropwave 2>&1' | sed 's/^/    /'
fi

# ─────────────────────────── 验收 ───────────────────────────
if (( DO_VERIFY )); then
    base="https://${DROPWAVE_PUBLIC_IP}${DROPWAVE_BASE%/}"
    step "验收 $base"

    fail=0
    check() {
        local label=$1 expect=$2 actual=$3
        if [[ $actual == "$expect" ]]; then
            ok "$label → $actual"
        else
            printf '%s  ✗%s %s → %s(期望 %s)\n' "$R" "$N" "$label" "$actual" "$expect"
            fail=1
        fi
    }

    check "健康检查" "ok" \
        "$(curl -sS --max-time 10 "$base/healthz" 2>/dev/null || echo FAILED)"
    check "SPA 路由回落" "200" \
        "$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$base/room/ABC123" 2>/dev/null || echo FAILED)"
    # WebSocket 必须强制 HTTP/1.1:HTTP/2 上 Upgrade 是另一套机制,会返回 400。
    # 升级成功后连接一直挂着,curl 必然以超时(28)退出 —— 但状态码那时已经写出来了,
    # 所以这里只吞掉退出码,绝不能再补一个 echo,否则会拼成 "101101"。
    check "WebSocket 升级" "101" \
        "$(curl -sS --http1.1 --max-time 5 -o /dev/null -w '%{http_code}' \
            -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
            -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
            "$base/ws" 2>/dev/null || true)"

    # 两个探针都从环境变量取主机/基路径(set -a 已把 .env 导出),不写死。
    if command -v python3 >/dev/null 2>&1; then
        if [[ -f deploy/stun_probe.py ]]; then
            if out=$(python3 deploy/stun_probe.py 2>&1); then
                ok "TURN 可达 ${DIM}(${out#OK: })${N}"
            else
                printf '%s  ✗%s TURN 探测失败:%s\n' "$R" "$N" "$out"; fail=1
            fi
        fi
        # 走完整信令握手,确认 ICE 配置(含 TURN 凭据)真的下发到了客户端
        if [[ -f deploy/ws_probe.py ]]; then
            if out=$(python3 deploy/ws_probe.py 2>&1); then
                ok "ICE 下发 ${DIM}($(printf '%s' "$out" | tail -1))${N}"
            else
                printf '%s  ✗%s ICE 探测失败:\n%s\n' "$R" "$N" "$out"; fail=1
            fi
        fi
    else
        warn "没有 python3,跳过 TURN / ICE 探测"
    fi

    (( fail == 0 )) || die "验收未全部通过"
    printf '\n%s部署完成:%s%s\n' "$G" "$base/" "$N"
fi
