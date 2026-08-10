"""连上 wss://…/dropwave/ws,读第一条服务器消息。

signaling.rs:100 在连接建立后立即下发 ice_servers,所以只要能读到这条消息
并且里面带着 turn: 条目和凭据,就证明:反代的 WS 透传正常、前缀剥离正确、
TURN 配置真的下发到了客户端。

不依赖第三方库 —— 手写 RFC 6455 握手 + 单帧解析。

用法:
    python3 ws_probe.py [主机] [基路径]
    DROPWAVE_PUBLIC_IP=… DROPWAVE_BASE=… python3 ws_probe.py

主机与基路径都不写死,优先取命令行参数,其次取环境变量(与 .env 同名)。
"""

import base64
import json
import os
import secrets
import socket
import ssl
import sys

HOST = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("DROPWAVE_PUBLIC_IP")
if not HOST:
    sys.exit("用法:ws_probe.py <主机> [基路径],或设置 DROPWAVE_PUBLIC_IP")

# 基路径首尾都可能带 /,统一成「无尾斜杠」再拼 /ws
BASE = (sys.argv[2] if len(sys.argv) > 2 else os.environ.get("DROPWAVE_BASE", "/")).rstrip("/")
PORT = 443
PATH = f"{BASE}/ws"

key = base64.b64encode(secrets.token_bytes(16)).decode()
req = (
    f"GET {PATH} HTTP/1.1\r\n"
    f"Host: {HOST}\r\n"
    "Upgrade: websocket\r\n"
    "Connection: Upgrade\r\n"
    f"Sec-WebSocket-Key: {key}\r\n"
    "Sec-WebSocket-Version: 13\r\n"
    "\r\n"
)

ctx = ssl.create_default_context()
raw = socket.create_connection((HOST, PORT), timeout=10)
# 不设 ALPN,让服务器走 HTTP/1.1 —— WebSocket 升级在 HTTP/2 上是另一套机制
sock = ctx.wrap_socket(raw, server_hostname=HOST)
sock.settimeout(10)
sock.sendall(req.encode())

# ── 读握手响应头 ──
buf = b""
while b"\r\n\r\n" not in buf:
    chunk = sock.recv(4096)
    if not chunk:
        print("FAIL: 握手期间连接被关闭")
        sys.exit(1)
    buf += chunk

head, _, rest = buf.partition(b"\r\n\r\n")
status = head.split(b"\r\n")[0].decode()
if "101" not in status:
    print(f"FAIL: 期望 101 Switching Protocols,实际 {status}")
    sys.exit(1)
print(f"握手: {status}")

# ── 读一个文本帧(服务器发给客户端的帧不掩码)──
def read_exact(n, pre):
    data = pre
    while len(data) < n:
        chunk = sock.recv(n - len(data))
        if not chunk:
            raise RuntimeError("连接提前关闭")
        data += chunk
    return data

frame = read_exact(2, rest)
opcode = frame[0] & 0x0F
length = frame[1] & 0x7F
frame = frame[2:]
if length == 126:
    frame = read_exact(2, frame)
    length = int.from_bytes(frame[:2], "big")
    frame = frame[2:]
elif length == 127:
    frame = read_exact(8, frame)
    length = int.from_bytes(frame[:8], "big")
    frame = frame[8:]

payload = read_exact(length, frame)[:length]
sock.close()

if opcode != 0x1:
    print(f"FAIL: 期望文本帧,实际 opcode=0x{opcode:x}")
    sys.exit(1)

msg = json.loads(payload.decode())
print(f"首条消息 t={msg.get('t')}")

if msg.get("t") != "ice_servers":
    print(f"注意: 首条不是 ice_servers,内容={msg}")
    sys.exit(1)

for entry in msg.get("servers", []):
    urls = entry.get("urls", [])
    has_cred = bool(entry.get("username")) and bool(entry.get("credential"))
    kind = "TURN(带凭据)" if has_cred else "STUN"
    print(f"  {kind}: {urls}")

turn = [e for e in msg.get("servers", []) if any(u.startswith("turn:") for u in e.get("urls", []))]
if not turn:
    print("FAIL: 没有下发任何 turn: 条目 —— TURN 未生效")
    sys.exit(1)
if not (turn[0].get("username") and turn[0].get("credential")):
    print("FAIL: turn: 条目缺少短时效凭据")
    sys.exit(1)
print("OK: TURN 已下发且带短时效凭据")
