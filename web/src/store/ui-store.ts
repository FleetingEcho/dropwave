import { create } from "zustand";
import type {
  ErrorCode,
  FileMeta,
  Peer,
  PeerId,
  PeerState,
  RelayFile,
  RoomMode,
} from "@/core/types";

/**
 * UI 状态。
 *
 * 只放**结构性**状态:房间、成员、传输条目的增删与状态迁移。
 * 高频进度数值走 lib/progress-bus.ts,不进这里 —— 否则 10Hz 的
 * batch:progress 会把整棵传输列表反复重渲染。
 */

export type Phase = "landing" | "connecting" | "room";

export type TransferDirection = "send" | "recv";

export type TransferStatus = "pending" | "active" | "done" | "failed";

export interface TransferEntry {
  batchId: string;
  peerId: PeerId;
  direction: TransferDirection;
  files: FileMeta[];
  total: number;
  status: TransferStatus;
  /** 失败原因 / 取消说明 */
  reason?: string;
  startedAt: number;
  endedAt?: number;
}

export interface IncomingOffer {
  from: PeerId;
  batchId: string;
  files: FileMeta[];
}

export interface ChatMessage {
  id: string;
  /** "self" 表示本机发出 */
  from: PeerId | "self";
  body: string;
  at: number;
}

export interface RoomFault {
  code: ErrorCode | string;
  message: string;
}

/**
 * 上传模式下,一次进行中的上传。
 *
 * `finishing` = 字节已经发完,还在等服务器广播 relay:added。
 * 广播到了就把这条删掉,文件转到 relayFiles 列表里。
 */
export type UploadStatus = "uploading" | "finishing" | "failed";

export interface UploadEntry {
  uploadId: string;
  name: string;
  size: number;
  status: UploadStatus;
  /** 失败原因,直接用引擎给的中文文案 */
  reason?: string;
  startedAt: number;
}

interface UiState {
  phase: Phase;
  /** 正在进行的动作,用于按钮 loading 态 */
  pending: "create" | "join" | null;
  room: string | null;
  self: Peer | null;
  peers: Peer[];
  peerStates: Record<PeerId, PeerState>;
  transfers: TransferEntry[];
  offers: IncomingOffer[];
  messages: ChatMessage[];
  fault: RoomFault | null;

  /** 房间级传输模式(PROTOCOL.md §8.2),默认直连 */
  mode: RoomMode;
  /** 服务器上现存的文件,仅上传模式有意义 */
  relayFiles: RelayFile[];
  /** 本机正在上传的条目 */
  uploads: UploadEntry[];

  beginCreate(): void;
  beginJoin(): void;
  cancelPending(): void;

  roomJoined(room: string, self: Peer): void;
  roomFailed(fault: RoomFault): void;
  roomClosed(): void;
  clearFault(): void;

  peerJoined(peer: Peer): void;
  peerLeft(id: PeerId): void;
  peerState(id: PeerId, state: PeerState): void;

  addTransfer(entry: TransferEntry): void;
  markTransfer(batchId: string, status: TransferStatus, reason?: string): void;
  removeTransfer(batchId: string): void;
  clearFinished(): void;

  pushOffer(offer: IncomingOffer): void;
  dropOffer(batchId: string): void;

  addMessage(message: ChatMessage): void;

  /** 模式已切换(本机切的或别人切的都走这里) */
  modeChanged(mode: RoomMode): void;
  relayFileAdded(file: RelayFile): void;
  relayFileRemoved(id: string): void;

  uploadStarted(entry: UploadEntry): void;
  uploadFinishing(uploadId: string): void;
  uploadFailed(uploadId: string, reason: string): void;
  /** 上传完成落地成 RelayFile,或用户取消 / 撤掉失败条 */
  uploadCleared(uploadId: string): void;
}

const INITIAL = {
  phase: "landing" as Phase,
  pending: null,
  room: null,
  self: null,
  peers: [] as Peer[],
  peerStates: {} as Record<PeerId, PeerState>,
  transfers: [] as TransferEntry[],
  offers: [] as IncomingOffer[],
  messages: [] as ChatMessage[],
  fault: null,
  mode: "direct" as RoomMode,
  relayFiles: [] as RelayFile[],
  uploads: [] as UploadEntry[],
};

export const useUiStore = create<UiState>((set) => ({
  ...INITIAL,

  beginCreate: () => set({ phase: "connecting", pending: "create", fault: null }),
  beginJoin: () => set({ phase: "connecting", pending: "join", fault: null }),
  cancelPending: () => set({ phase: "landing", pending: null }),

  // 进房间必须清空上一个房间残留的状态 —— peers / 传输记录 / 消息 / 待确认
  // 都是房间作用域的。不清的话,在同一标签页里换房间会看到上一轮的传输记录,
  // 和一个永远「已断开」的幽灵设备。
  roomJoined: (room, self) =>
    set({
      phase: "room",
      pending: null,
      room,
      self,
      fault: null,
      peers: [],
      peerStates: {},
      transfers: [],
      offers: [],
      messages: [],
      // 模式与服务器上的文件都是房间作用域的,换房间必须清干净
      mode: "direct",
      relayFiles: [],
      uploads: [],
    }),

  roomFailed: (fault) => set({ phase: "landing", pending: null, fault }),

  roomClosed: () => set({ ...INITIAL }),

  clearFault: () => set({ fault: null }),

  peerJoined: (peer) =>
    set((s) =>
      s.peers.some((p) => p.id === peer.id)
        ? s
        : {
            peers: [...s.peers, peer],
            peerStates: { ...s.peerStates, [peer.id]: "connecting" },
          },
    ),

  peerLeft: (id) =>
    set((s) => {
      const { [id]: _removed, ...rest } = s.peerStates;
      return { peers: s.peers.filter((p) => p.id !== id), peerStates: rest };
    }),

  peerState: (id, state) =>
    set((s) =>
      s.peerStates[id] === state
        ? s
        : { peerStates: { ...s.peerStates, [id]: state } },
    ),

  addTransfer: (entry) => set((s) => ({ transfers: [entry, ...s.transfers] })),

  markTransfer: (batchId, status, reason) =>
    set((s) => ({
      transfers: s.transfers.map((t) =>
        t.batchId === batchId
          ? {
              ...t,
              status,
              reason,
              endedAt:
                status === "done" || status === "failed" ? Date.now() : undefined,
            }
          : t,
      ),
    })),

  removeTransfer: (batchId) =>
    set((s) => ({ transfers: s.transfers.filter((t) => t.batchId !== batchId) })),

  clearFinished: () =>
    set((s) => ({
      transfers: s.transfers.filter(
        (t) => t.status === "pending" || t.status === "active",
      ),
    })),

  pushOffer: (offer) =>
    set((s) =>
      s.offers.some((o) => o.batchId === offer.batchId)
        ? s
        : { offers: [...s.offers, offer] },
    ),

  dropOffer: (batchId) =>
    set((s) => ({ offers: s.offers.filter((o) => o.batchId !== batchId) })),

  addMessage: (message) =>
    set((s) => ({ messages: [...s.messages.slice(-49), message] })),

  // 切模式时进行中的传输一律作废(PROTOCOL.md §8.2),不做跨模式续传。
  // 这里只改 UI 状态,取消动作由引擎自己完成。
  modeChanged: (mode) =>
    set((s) =>
      s.mode === mode
        ? s
        : {
            mode,
            transfers: s.transfers.map((t) =>
              t.status === "pending" || t.status === "active"
                ? {
                    ...t,
                    status: "failed" as const,
                    reason: "切换了传输模式",
                    endedAt: Date.now(),
                  }
                : t,
            ),
            uploads: s.uploads.filter((u) => u.status === "failed"),
            offers: [],
          },
    ),

  relayFileAdded: (file) =>
    set((s) =>
      s.relayFiles.some((f) => f.id === file.id)
        ? s
        : { relayFiles: [file, ...s.relayFiles] },
    ),

  relayFileRemoved: (id) =>
    set((s) => ({ relayFiles: s.relayFiles.filter((f) => f.id !== id) })),

  uploadStarted: (entry) => set((s) => ({ uploads: [...s.uploads, entry] })),

  uploadFinishing: (uploadId) =>
    set((s) => ({
      uploads: s.uploads.map((u) =>
        u.uploadId === uploadId && u.status === "uploading"
          ? { ...u, status: "finishing" as const }
          : u,
      ),
    })),

  uploadFailed: (uploadId, reason) =>
    set((s) => ({
      uploads: s.uploads.map((u) =>
        u.uploadId === uploadId
          ? { ...u, status: "failed" as const, reason }
          : u,
      ),
    })),

  uploadCleared: (uploadId) =>
    set((s) => ({ uploads: s.uploads.filter((u) => u.uploadId !== uploadId) })),
}));

/** 房间里是否有正在传输的批次 —— 主视觉据此在「呼吸」与「流动」间切换 */
export function hasActiveTransfer(transfers: TransferEntry[]): boolean {
  return transfers.some((t) => t.status === "active" || t.status === "pending");
}
