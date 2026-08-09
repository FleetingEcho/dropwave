/**
 * DropWave —— 共享类型契约(冻结)
 *
 * ⚠️ 本文件是传输引擎与 UI 层之间的唯一接缝,对应 PROTOCOL.md。
 *    任何一方都不得单方面修改。需要改动请先提出。
 */

// ─────────────────────────── 常量 ───────────────────────────

export const CHUNK_SIZE = 64 * 1024;
export const FRAME_HEADER_SIZE = 12;
export const DATA_CHANNEL_COUNT = 4;
export const HIGH_WATER_MARK = 16 * 1024 * 1024;
export const LOW_WATER_MARK = 4 * 1024 * 1024;
export const MAX_ROOM_SIZE = 8;
export const PROGRESS_HZ = 10;

export const FLAG_LAST_CHUNK = 0x1;

export const ROOM_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const ROOM_CODE_LENGTH = 6;

// ─────────────────────────── 基础类型 ───────────────────────────

export type PeerId = string;

export type DeviceKind = "desktop" | "laptop" | "phone" | "tablet";

export interface Peer {
  id: PeerId;
  name: string;
  kind: DeviceKind;
}

export interface FileMeta {
  id: number;
  name: string;
  size: number;
  mime: string;
  lastModified: number;
  chunks: number;
}

/** 连接质量状态。`direct` = P2P 直连,`relayed` = 走 TURN 中继 */
export type PeerState =
  | "connecting"
  | "direct"
  | "relayed"
  | "failed"
  | "closed";

// ─────────────────────────── 信令消息 ───────────────────────────

export type ErrorCode =
  | "room_not_found"
  | "room_full"
  | "rate_limited"
  | "bad_request"
  | "peer_not_found";

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type ClientMsg =
  | { t: "create_room"; name: string; kind: DeviceKind }
  | { t: "join_room"; room: string; name: string; kind: DeviceKind }
  | { t: "leave_room" }
  | { t: "signal"; to: PeerId; data: SignalData }
  | { t: "ping" };

export type ServerMsg =
  | { t: "joined"; room: string; self: Peer; peers: Peer[] }
  | { t: "peer_joined"; peer: Peer }
  | { t: "peer_left"; id: PeerId }
  | { t: "signal"; from: PeerId; data: SignalData }
  | { t: "ice_servers"; servers: IceServer[] }
  | { t: "error"; code: ErrorCode; message: string }
  | { t: "pong" };

export type SignalData =
  | { kind: "description"; description: RTCSessionDescriptionInit }
  | { kind: "candidate"; candidate: RTCIceCandidateInit | null };

// ─────────────────────────── 控制通道消息 ───────────────────────────

export type CtrlMsg =
  | { t: "offer_files"; batchId: string; files: FileMeta[] }
  | { t: "accept_batch"; batchId: string }
  | { t: "reject_batch"; batchId: string; reason?: string }
  | { t: "cancel_batch"; batchId: string }
  | { t: "file_start"; batchId: string; fileId: number }
  | { t: "file_complete"; batchId: string; fileId: number; hash: string }
  | { t: "file_verified"; batchId: string; fileId: number }
  | { t: "file_failed"; batchId: string; fileId: number; reason: string }
  | { t: "batch_complete"; batchId: string }
  | { t: "text"; id: string; body: string; at: number }
  | { t: "ping" }
  | { t: "pong" };

// ─────────────────────────── 落盘抽象 ───────────────────────────

export interface FileSink {
  write(chunk: Uint8Array, offset: number): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/** 由 UI 在用户手势内构造(showDirectoryPicker),引擎按文件调用 */
export type SinkFactory = (meta: FileMeta) => Promise<FileSink>;

// ─────────────────────────── 引擎事件 ───────────────────────────

export interface EngineEvents {
  "room:joined": { room: string; self: Peer };
  "room:error": { code: string; message: string };
  "room:closed": Record<string, never>;

  "peer:joined": { peer: Peer };
  "peer:left": { id: PeerId };
  "peer:state": { id: PeerId; state: PeerState };

  "batch:incoming": { from: PeerId; batchId: string; files: FileMeta[] };
  "batch:progress": {
    batchId: string;
    peerId: PeerId;
    sent: number;
    total: number;
    bps: number;
  };
  "batch:done": { batchId: string; peerId: PeerId };
  "batch:failed": { batchId: string; peerId: PeerId; reason: string };
  /**
   * 该 peer 的发送方向上批次正在排队(PROTOCOL.md §3.3)。
   * `position` 从 1 起数,1 = 前面还有 1 个活跃批次。position 变化会重新发。
   */
  "batch:queued": { batchId: string; peerId: PeerId; position: number };

  "file:progress": {
    batchId: string;
    peerId: PeerId;
    fileId: number;
    received: number;
    total: number;
  };

  "text:received": { from: PeerId; id: string; body: string; at: number };
}

export type Unsubscribe = () => void;

export interface Engine {
  createRoom(name: string, kind: DeviceKind): Promise<void>;
  joinRoom(code: string, name: string, kind: DeviceKind): Promise<void>;
  leaveRoom(): void;

  /** 广播给房间内所有 peer,返回 batchId */
  sendFiles(files: File[]): Promise<string>;
  acceptBatch(peerId: PeerId, batchId: string, sink: SinkFactory): void;
  rejectBatch(peerId: PeerId, batchId: string, reason?: string): void;
  cancelBatch(batchId: string): void;

  sendText(body: string): void;

  on<K extends keyof EngineEvents>(
    e: K,
    fn: (p: EngineEvents[K]) => void,
  ): Unsubscribe;

  destroy(): void;
}
