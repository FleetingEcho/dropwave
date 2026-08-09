import { create } from "zustand";
import type { ErrorCode, FileMeta, Peer, PeerId, PeerState } from "@/core/types";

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
}));

/** 房间里是否有正在传输的批次 —— 主视觉据此在「呼吸」与「流动」间切换 */
export function hasActiveTransfer(transfers: TransferEntry[]): boolean {
  return transfers.some((t) => t.status === "active" || t.status === "pending");
}
