"""从公网侧探测 TURN/STUN 是否真的可达。

发一个 STUN Binding Request(RFC 5389),期待 Binding Success Response
并解析出 XOR-MAPPED-ADDRESS —— 这同时验证了三件事:
UDP 3478 在防火墙上放行、TURN 进程在监听、返回路径通畅。
"""

import os
import secrets
import socket
import struct
import sys

HOST = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("DROPWAVE_PUBLIC_IP")
if not HOST:
    sys.exit("用法:stun_probe.py <主机> [端口],或设置 DROPWAVE_PUBLIC_IP")
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else int(os.environ.get("DROPWAVE_TURN_PORT", 3478))

MAGIC = 0x2112A442
BIND_REQUEST = 0x0001
BIND_SUCCESS = 0x0101
XOR_MAPPED_ADDRESS = 0x0020

txid = secrets.token_bytes(12)
# header: type(2) length(2) magic(4) txid(12);无属性所以 length=0
packet = struct.pack("!HHI", BIND_REQUEST, 0, MAGIC) + txid

sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.settimeout(5)
try:
    sock.sendto(packet, (HOST, PORT))
    data, _ = sock.recvfrom(2048)
except socket.timeout:
    print(f"FAIL: {HOST}:{PORT}/udp 5 秒无响应(防火墙未放行,或 TURN 没在监听)")
    sys.exit(1)
finally:
    sock.close()

msg_type, msg_len, magic = struct.unpack("!HHI", data[:8])
if magic != MAGIC or data[8:20] != txid:
    print("FAIL: 响应的 magic cookie 或事务 ID 对不上")
    sys.exit(1)
if msg_type != BIND_SUCCESS:
    print(f"FAIL: 期望 Binding Success(0x0101),实际 0x{msg_type:04x}")
    sys.exit(1)

# 遍历属性,找 XOR-MAPPED-ADDRESS
offset = 20
end = 20 + msg_len
while offset + 4 <= end:
    attr_type, attr_len = struct.unpack("!HH", data[offset : offset + 4])
    value = data[offset + 4 : offset + 4 + attr_len]
    if attr_type == XOR_MAPPED_ADDRESS and len(value) >= 8:
        port = struct.unpack("!H", value[2:4])[0] ^ (MAGIC >> 16)
        ip = socket.inet_ntoa(
            bytes(b ^ m for b, m in zip(value[4:8], struct.pack("!I", MAGIC)))
        )
        print(f"OK: STUN Binding Success —— 服务器看到我的地址是 {ip}:{port}")
        sys.exit(0)
    # 属性按 4 字节对齐
    offset += 4 + attr_len + (-attr_len % 4)

print("OK: 收到 Binding Success,但没有 XOR-MAPPED-ADDRESS 属性")
