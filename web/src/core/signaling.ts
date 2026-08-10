/**
 * 信令层 WebSocket 客户端(PROTOCOL.md §1)。
 *
 * 职责:
 *  - 连接同源 `/ws`,协议按 location.protocol 推导(https → wss)
 *  - 类型安全的 send(ClientMsg) / 按 `t` 分发 ServerMsg
 *  - 断线自动重连(指数退避,上限 30s),重连后自动重新加入原房间
 *  - 应用层 ping/pong 保活(25s),避免中间代理掐掉空闲连接
 */

import { withBase } from "./base-path";
import type { ClientMsg, DeviceKind, ServerMsg } from "./types";

type MsgOf<K extends ServerMsg["t"]> = Extract<ServerMsg, { t: K }>;

const PING_INTERVAL_MS = 25_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;

/** 记录「我当前应该在哪个房间」,用于重连后自动恢复 */
interface RoomIntent {
  /** 已知房间码则 join,未知(create_room 尚未收到 joined)则 create */
  room: string | null;
  name: string;
  kind: DeviceKind;
}

export interface SignalingCallbacks {
  /** 每次(含重连)WebSocket 打开 */
  onOpen?: () => void;
  /** 每次连接断开 */
  onClose?: () => void;
  /** 重连后已重新发出 join/create,UI 可据此提示 */
  onReconnecting?: (attempt: number, delayMs: number) => void;
}

export class Signaling {
  #ws: WebSocket | null = null;
  #url: string;
  #closed = false;
  #attempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #intent: RoomIntent | null = null;
  #handlers = new Map<ServerMsg["t"], Set<(m: never) => void>>();
  #cb: SignalingCallbacks;
  /** 上传/下载凭据(PROTOCOL.md §8.4),每次 `joined` 下发,连接断开即失效 */
  #token: string | null = null;

  constructor(cb: SignalingCallbacks = {}, url?: string) {
    this.#cb = cb;
    this.#url = url ?? defaultWsUrl();
  }

  get connected(): boolean {
    return this.#ws?.readyState === WebSocket.OPEN;
  }

  /** 当前连接的 HTTP 凭据;未入房或已断线为 null */
  get token(): string | null {
    return this.#token;
  }

  /** 当前房间码;尚未收到 `joined` 时为 null */
  get room(): string | null {
    return this.#intent?.room ?? null;
  }

  /** 信令 WebSocket 地址,供上层推导同源 HTTP 地址 */
  get url(): string {
    return this.#url;
  }

  // ── 订阅 ──────────────────────────────────────────────

  on<K extends ServerMsg["t"]>(t: K, fn: (m: MsgOf<K>) => void): () => void {
    let set = this.#handlers.get(t);
    if (!set) {
      set = new Set();
      this.#handlers.set(t, set);
    }
    const h: (m: never) => void = fn;
    set.add(h);
    return () => {
      this.#handlers.get(t)?.delete(h);
    };
  }

  // ── 连接管理 ──────────────────────────────────────────

  connect(): void {
    if (this.#closed) return;
    if (
      this.#ws &&
      (this.#ws.readyState === WebSocket.OPEN ||
        this.#ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    const ws = new WebSocket(this.#url);
    this.#ws = ws;

    ws.onopen = () => {
      this.#attempt = 0;
      this.#startPing();
      this.#cb.onOpen?.();
      // 连接就绪后立刻补发入房意图(首次连接与重连走同一条路径)
      this.#resumeRoom();
    };

    ws.onmessage = (ev: MessageEvent<unknown>) => {
      if (typeof ev.data !== "string") return;
      const msg = parseServerMsg(ev.data);
      if (!msg) {
        console.warn("[dropwave] 丢弃非法信令消息");
        return;
      }
      if (msg.t === "joined") {
        this.#rememberRoom(msg.room);
        this.#token = msg.token;
      }
      this.#dispatch(msg);
    };

    ws.onclose = () => {
      this.#stopPing();
      // token 与连接绑定,断开即失效 —— 留着只会让上传拿到 403
      this.#token = null;
      if (this.#ws === ws) this.#ws = null;
      this.#cb.onClose?.();
      this.#scheduleReconnect();
    };

    ws.onerror = () => {
      // onerror 之后必然跟 onclose,这里不重复调度重连
    };
  }

  send(msg: ClientMsg): void {
    if (msg.t === "create_room" || msg.t === "join_room") {
      this.#intent = {
        room: msg.t === "join_room" ? msg.room : null,
        name: msg.name,
        kind: msg.kind,
      };
    } else if (msg.t === "leave_room") {
      this.#intent = null;
      this.#token = null;
    }

    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      // 断线时不缓冲:signal 过期极快缓冲无意义,create/join 由 #resumeRoom 兜底,
      // ping 由保活定时器重新发起。这里只负责把连接拉起来。
      this.connect();
      return;
    }
    ws.send(JSON.stringify(msg));
  }

  /** 彻底关闭,不再重连。destroy() 路径专用。 */
  close(): void {
    this.#closed = true;
    this.#intent = null;
    this.#token = null;
    this.#stopPing();
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close();
      }
    }
    this.#handlers.clear();
  }

  // ── 内部 ──────────────────────────────────────────────

  #rememberRoom(room: string): void {
    if (this.#intent) this.#intent = { ...this.#intent, room };
  }

  #resumeRoom(): void {
    const intent = this.#intent;
    if (!intent) return;
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const msg: ClientMsg = intent.room
      ? {
          t: "join_room",
          room: intent.room,
          name: intent.name,
          kind: intent.kind,
        }
      : { t: "create_room", name: intent.name, kind: intent.kind };
    ws.send(JSON.stringify(msg));
  }

  #dispatch(msg: ServerMsg): void {
    const set = this.#handlers.get(msg.t);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        (fn as unknown as (m: ServerMsg) => void)(msg);
      } catch (err) {
        console.error("[dropwave] 信令回调异常:", msg.t, err);
      }
    }
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer !== null) return;
    const attempt = this.#attempt++;
    // 指数退避 + ±20% 抖动,上限 30s
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.#cb.onReconnecting?.(attempt + 1, delay);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.connect();
    }, delay);
  }

  #startPing(): void {
    this.#stopPing();
    this.#pingTimer = setInterval(() => {
      if (this.connected) this.#ws?.send(JSON.stringify({ t: "ping" }));
    }, PING_INTERVAL_MS);
  }

  #stopPing(): void {
    if (this.#pingTimer !== null) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
  }
}

/** 同源 `/ws`(带部署前缀),http→ws / https→wss */
export function defaultWsUrl(): string {
  const loc = globalThis.location;
  const proto = loc.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${loc.host}${withBase("/ws")}`;
}

const SERVER_TAGS = new Set<ServerMsg["t"]>([
  "joined",
  "peer_joined",
  "peer_left",
  "signal",
  "ice_servers",
  "mode_changed",
  "relay_file_added",
  "relay_file_removed",
  "error",
  "pong",
]);

/** 解析并浅校验服务器消息 */
export function parseServerMsg(raw: string): ServerMsg | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const t = obj["t"];
  if (typeof t !== "string" || !SERVER_TAGS.has(t as ServerMsg["t"])) {
    return null;
  }
  return parsed as ServerMsg;
}
