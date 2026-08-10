/**
 * Engine —— 把信令、Perfect Negotiation、传输调度组装成 types.ts 的 Engine 接口。
 * UI 只依赖这一层,内部实现全部不可见。
 */

import { Emitter } from "./emitter";
import { PeerLink } from "./peer";
import {
  downloadUrl,
  httpOriginFromWs,
  removeRelayFile as httpRemoveRelayFile,
  uploadFile as httpUploadFile,
  UPLOAD_CANCELLED_REASON,
  type UploadHandle,
} from "./relay";
import { Signaling } from "./signaling";
import { buildMetas, ReceiveSession, SendSession } from "./transfer";
import type {
  CtrlMsg,
  DeviceKind,
  Engine,
  EngineEvents,
  FileMeta,
  IceServer,
  Peer,
  PeerId,
  PeerState,
  RelayFile,
  RoomMode,
  SinkFactory,
  Unsubscribe,
} from "./types";

/** 单个 peer 的运行时状态 */
interface PeerRuntime {
  peer: Peer;
  link: PeerLink | null;
  /** link 未建立前先缓存收到的信令 */
  pendingSignals: Parameters<PeerLink["handleSignal"]>[0][];
  /**
   * 发送方向的**活跃**会话。PROTOCOL.md §3.3 规定同一 peer 同一方向
   * 任意时刻只能有一个活跃批次(帧头只有 fileId,并发会撞车),
   * 所以这个 Map 最多只有一项。
   */
  sends: Map<string, SendSession>;
  /** 等待发送的批次,按入队顺序 */
  sendQueue: string[];
  recvs: Map<string, ReceiveSession>;
  /** 已收到 offer_files 但用户尚未 accept/reject */
  offers: Map<string, FileMeta[]>;
}

/** 待发送但连接尚未就绪的批次 */
interface PendingBatch {
  files: File[];
  metas: FileMeta[];
}

const DEFAULT_ICE: IceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

class EngineImpl implements Engine {
  #emitter = new Emitter<EngineEvents>();
  #sig: Signaling;
  #unsubs: Unsubscribe[] = [];
  #peers = new Map<PeerId, PeerRuntime>();
  #selfId: PeerId | null = null;
  #iceServers: IceServer[] = DEFAULT_ICE;
  #iceReady = false;
  /** batchId → 待广播的文件,供后加入 / 后就绪的 peer 补发 */
  #batches = new Map<string, PendingBatch>();
  #destroyed = false;

  // ── 上传模式(PROTOCOL.md §8)──
  /** 房间当前模式,默认 direct;以服务器广播为准,本地不抢先改 */
  #mode: RoomMode = "direct";
  /** HTTP 接口的源,与信令同源 */
  #origin: string;
  /** uploadId → 进行中的上传句柄 */
  #uploads = new Map<string, UploadHandle>();
  /** 服务器上已有的文件,removeRelayFile 需要靠它判断文件是否还在 */
  #relayFiles = new Map<string, RelayFile>();

  constructor(url?: string) {
    this.#origin = httpOriginFromWs(url);
    this.#sig = new Signaling(
      {
        onClose: () => {
          // WebSocket 断了不影响已建立的 P2P 连接,这里只提示
          console.warn("[dropwave] 信令连接断开,正在重连…");
        },
      },
      url,
    );
    this.#wireSignaling();
    this.#sig.connect();
  }

  // ── Engine 接口 ───────────────────────────────────────

  on<K extends keyof EngineEvents>(
    e: K,
    fn: (p: EngineEvents[K]) => void,
  ): Unsubscribe {
    return this.#emitter.on(e, fn);
  }

  async createRoom(name: string, kind: DeviceKind): Promise<void> {
    this.#sig.send({ t: "create_room", name, kind });
  }

  async joinRoom(code: string, name: string, kind: DeviceKind): Promise<void> {
    this.#sig.send({ t: "join_room", room: code.toUpperCase(), name, kind });
  }

  leaveRoom(): void {
    this.#sig.send({ t: "leave_room" });
    this.#abortAllUploads();
    this.#teardownPeers();
    this.#batches.clear();
    this.#relayFiles.clear();
    this.#mode = "direct";
    this.#emitter.emit("room:closed", {});
  }

  async sendFiles(files: File[]): Promise<string> {
    if (files.length === 0) throw new Error("没有可发送的文件");
    if (this.#mode === "relay") {
      // 模式是房间级的,relay 模式下 P2P 通道已经拆掉,发出去也没人收
      throw new Error("当前是上传模式,请改用上传");
    }
    const batchId = randomId();
    const metas = buildMetas(files);
    this.#batches.set(batchId, { files, metas });
    for (const rt of this.#peers.values()) {
      this.#startSend(rt, batchId, files, metas);
    }
    return batchId;
  }

  acceptBatch(peerId: PeerId, batchId: string, sink: SinkFactory): void {
    const rt = this.#peers.get(peerId);
    const metas = rt?.offers.get(batchId);
    if (!rt || !rt.link || !metas) return;
    rt.offers.delete(batchId);
    const session = new ReceiveSession(batchId, metas, rt.link, sink, {
      onFileProgress: (fileId, received, total) =>
        this.#emitter.emit("file:progress", {
          batchId,
          peerId,
          fileId,
          received,
          total,
        }),
      onDone: () => {
        this.#emitter.emit("batch:done", { batchId, peerId });
        rt.recvs.get(batchId)?.destroy();
        rt.recvs.delete(batchId);
      },
      onFailed: (reason) => {
        this.#emitter.emit("batch:failed", { batchId, peerId, reason });
        rt.recvs.get(batchId)?.destroy();
        rt.recvs.delete(batchId);
      },
    });
    rt.recvs.set(batchId, session);
    session.accept();
  }

  rejectBatch(peerId: PeerId, batchId: string, reason?: string): void {
    const rt = this.#peers.get(peerId);
    if (!rt?.link) return;
    rt.offers.delete(batchId);
    rt.link.sendCtrl({ t: "reject_batch", batchId, reason });
  }

  cancelBatch(batchId: string): void {
    this.#batches.delete(batchId);
    for (const rt of this.#peers.values()) {
      // 还在排队里的直接摘掉,不用通知对端 —— 它根本没收到过 offer_files
      const queuedAt = rt.sendQueue.indexOf(batchId);
      if (queuedAt >= 0) rt.sendQueue.splice(queuedAt, 1);

      const send = rt.sends.get(batchId);
      if (send) {
        rt.link?.sendCtrl({ t: "cancel_batch", batchId });
        send.destroy();
        rt.sends.delete(batchId);
        // 活跃批次被取消 → 让出通道给队列里的下一批
        this.#drainSendQueue(rt);
      }
      const recv = rt.recvs.get(batchId);
      if (recv) {
        rt.link?.sendCtrl({ t: "cancel_batch", batchId });
        recv.destroy();
        rt.recvs.delete(batchId);
      }
      rt.offers.delete(batchId);
    }
  }

  sendText(body: string): void {
    const msg: CtrlMsg = {
      t: "text",
      id: randomId(),
      body,
      at: Date.now(),
    };
    for (const rt of this.#peers.values()) rt.link?.sendCtrl(msg);
  }

  // ── 上传模式 ──────────────────────────────────────────

  setMode(mode: RoomMode): void {
    if (mode === this.#mode) return;
    // 只发请求,不本地抢跑:模式必须全房间一致,以服务器的 mode_changed 为准
    this.#sig.send({ t: "set_mode", mode });
  }

  uploadFile(file: File): string {
    const uploadId = randomId();
    const token = this.#sig.token;
    const room = this.#sig.room;

    if (this.#mode !== "relay") {
      this.#failUpload(uploadId, "当前不是上传模式,无法上传");
      return uploadId;
    }
    if (!token || !room) {
      this.#failUpload(uploadId, "尚未加入房间,或凭据已失效,请刷新页面");
      return uploadId;
    }

    const handle = httpUploadFile(
      file,
      token,
      room,
      {
        onProgress: (sent, total, bps) =>
          this.#emitter.emit("relay:progress", { uploadId, sent, total, bps }),
        onDone: () => {
          // 不在这里 emit relay:added —— 文件条目统一由服务器的
          // relay_file_added 广播产生,否则上传者会看到两条重复记录
          this.#uploads.delete(uploadId);
        },
        onFailed: (reason) => {
          this.#uploads.delete(uploadId);
          this.#emitter.emit("relay:failed", { uploadId, reason });
        },
      },
      this.#origin,
    );
    this.#uploads.set(uploadId, handle);
    return uploadId;
  }

  cancelUpload(uploadId: string): void {
    const handle = this.#uploads.get(uploadId);
    if (!handle) return;
    this.#uploads.delete(uploadId);
    handle.abort();
    // XHR 的 onabort 是异步的,而句柄已经摘掉了,这里直接补终态事件
    this.#emitter.emit("relay:failed", {
      uploadId,
      reason: UPLOAD_CANCELLED_REASON,
    });
  }

  removeRelayFile(id: string): void {
    const token = this.#sig.token;
    const room = this.#sig.room;
    if (!token || !room) return;
    if (!this.#relayFiles.has(id)) return;
    // 成功后服务器会广播 relay_file_removed,本地不抢先删
    void httpRemoveRelayFile(room, id, token, this.#origin).catch(
      (err: unknown) => {
        this.#emitter.emit("room:error", {
          code: "forbidden",
          message: err instanceof Error ? err.message : "删除失败",
        });
      },
    );
  }

  relayDownloadUrl(id: string): string {
    const token = this.#sig.token ?? "";
    const room = this.#sig.room ?? "";
    return downloadUrl(this.#origin, room, id, token);
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#abortAllUploads();
    this.#relayFiles.clear();
    this.#teardownPeers();
    this.#batches.clear();
    for (const un of this.#unsubs) un();
    this.#unsubs = [];
    this.#sig.close();
    this.#emitter.clear();
  }

  // ── 信令装配 ──────────────────────────────────────────

  #wireSignaling(): void {
    this.#unsubs.push(
      this.#sig.on("ice_servers", (m) => {
        this.#iceServers = m.servers.length > 0 ? m.servers : DEFAULT_ICE;
        this.#iceReady = true;
        // ICE 配置到齐后,把之前挂起的 peer 全部建链
        for (const rt of this.#peers.values()) this.#ensureLink(rt);
      }),

      this.#sig.on("joined", (m) => {
        this.#selfId = m.self.id;
        // 重连后重新入房:清掉旧 peer,按新名单重建
        this.#teardownPeers();
        this.#emitter.emit("room:joined", { room: m.room, self: m.self });

        // 房间模式与已有文件先落地,再发 peer —— relay 模式下不能去建 P2P 链路。
        // `mode:changed` 是 UI 唯一的模式来源(room:joined 不带 mode),
        // 所以入房时必须补发一次;`by` 只能填自己,服务器没告诉我们是谁切的。
        this.#mode = m.mode;
        this.#emitter.emit("mode:changed", { mode: m.mode, by: m.self.id });
        this.#relayFiles.clear();
        for (const f of m.files) {
          this.#relayFiles.set(f.id, f);
          this.#emitter.emit("relay:added", { file: f });
        }
        // 房里已有的成员也要逐个 emit `peer:joined`。
        // `room:joined` 事件本身不带 peers 名单(见 types.ts),UI 只认这一个
        // 事件来源;漏掉的话,后加入的一方会看不到房里已有的设备。
        for (const p of m.peers) {
          this.#addPeer(p);
          this.#emitter.emit("peer:joined", { peer: p });
        }
      }),

      this.#sig.on("peer_joined", (m) => {
        this.#addPeer(m.peer);
        this.#emitter.emit("peer:joined", { peer: m.peer });
      }),

      this.#sig.on("peer_left", (m) => {
        this.#removePeer(m.id);
        this.#emitter.emit("peer:left", { id: m.id });
      }),

      this.#sig.on("signal", (m) => {
        const rt = this.#peers.get(m.from);
        if (!rt) return;
        if (rt.link) rt.link.handleSignal(m.data);
        else rt.pendingSignals.push(m.data);
      }),

      this.#sig.on("mode_changed", (m) => {
        this.#applyMode(m.mode);
        this.#emitter.emit("mode:changed", { mode: m.mode, by: m.by });
      }),

      this.#sig.on("relay_file_added", (m) => {
        this.#relayFiles.set(m.file.id, m.file);
        this.#emitter.emit("relay:added", { file: m.file });
      }),

      this.#sig.on("relay_file_removed", (m) => {
        this.#relayFiles.delete(m.id);
        this.#emitter.emit("relay:removed", { id: m.id, by: m.by });
      }),

      this.#sig.on("error", (m) => {
        this.#emitter.emit("room:error", { code: m.code, message: m.message });
      }),
    );
  }

  // ── 模式切换 ──────────────────────────────────────────

  /**
   * 落地服务器广播的新模式(§8.2:切换时进行中的传输一律取消,不做跨模式续传)。
   *
   * - direct → relay:取消所有 P2P 传输并拆掉 peer 连接,但**保留 peer 名单**
   *   (人还在房间里,只是不再直连),否则 UI 的设备列表会整片消失
   * - relay → direct:重新建链;进行中的上传一并中止
   */
  #applyMode(mode: RoomMode): void {
    if (mode === this.#mode) return;
    this.#mode = mode;

    if (mode === "relay") {
      this.#cancelAllTransfers("已切换到上传模式,直连传输已取消");
      for (const rt of this.#peers.values()) this.#suspendLink(rt);
    } else {
      this.#abortAllUploads();
      for (const rt of this.#peers.values()) this.#ensureLink(rt);
    }
  }

  /**
   * 取消全部进行中的 P2P 传输并通知 UI。
   * 先 emit `batch:failed` 再销毁,否则 UI 会留下永远停在 60% 的进度条。
   */
  #cancelAllTransfers(reason: string): void {
    for (const rt of this.#peers.values()) {
      const peerId = rt.peer.id;
      const ids = new Set<string>([
        ...rt.sends.keys(),
        ...rt.recvs.keys(),
        ...rt.sendQueue,
      ]);
      for (const s of rt.sends.values()) s.destroy();
      for (const r of rt.recvs.values()) r.destroy();
      rt.sends.clear();
      rt.recvs.clear();
      rt.sendQueue.length = 0;
      rt.offers.clear();
      for (const batchId of ids) {
        this.#emitter.emit("batch:failed", { batchId, peerId, reason });
      }
    }
    // 清空待广播批次,否则回到 direct 重新建链时 onReady 会把它们又发一遍
    this.#batches.clear();
  }

  /** 拆掉一个 peer 的连接但保留其在房间里的身份,便于切回 direct 时重建 */
  #suspendLink(rt: PeerRuntime): void {
    if (!rt.link) return;
    rt.link.close();
    rt.link = null;
    rt.pendingSignals = [];
    this.#emitter.emit("peer:state", { id: rt.peer.id, state: "closed" });
  }

  #abortAllUploads(): void {
    for (const [uploadId, handle] of this.#uploads) {
      handle.abort();
      this.#emitter.emit("relay:failed", {
        uploadId,
        reason: UPLOAD_CANCELLED_REASON,
      });
    }
    this.#uploads.clear();
  }

  /** 上传还没起步就失败(模式不对 / 无凭据):异步 emit,让调用方先拿到 uploadId */
  #failUpload(uploadId: string, reason: string): void {
    queueMicrotask(() => {
      this.#emitter.emit("relay:failed", { uploadId, reason });
    });
  }

  // ── peer 生命周期 ─────────────────────────────────────

  #addPeer(peer: Peer): void {
    if (this.#peers.has(peer.id)) return;
    const rt: PeerRuntime = {
      peer,
      link: null,
      pendingSignals: [],
      sends: new Map(),
      sendQueue: [],
      recvs: new Map(),
      offers: new Map(),
    };
    this.#peers.set(peer.id, rt);
    this.#ensureLink(rt);
  }

  #ensureLink(rt: PeerRuntime): void {
    if (rt.link || !this.#iceReady) return;
    // relay 模式不建 P2P 链路(§8.2),切回 direct 时统一重建
    if (this.#mode === "relay") return;
    const selfId = this.#selfId;
    if (!selfId) return;

    const peerId = rt.peer.id;
    const link = new PeerLink(selfId, peerId, this.#iceServers, {
      sendSignal: (data) => this.#sig.send({ t: "signal", to: peerId, data }),
      onState: (state: PeerState) =>
        this.#emitter.emit("peer:state", { id: peerId, state }),
      onCtrl: (msg) => this.#onCtrl(rt, msg),
      onData: (frame) => {
        // 帧只可能属于接收会话;同一 peer 同时最多一个活跃接收批次的分片流,
        // 但为稳妥起见按 fileId 交给所有活跃接收会话自行认领(未知 fileId 会被丢弃)
        for (const recv of rt.recvs.values()) recv.onFrame(frame);
      },
      onReady: () => {
        // 连接就绪后补发所有已排队的批次
        for (const [batchId, batch] of this.#batches) {
          if (!rt.sends.has(batchId)) {
            this.#startSend(rt, batchId, batch.files, batch.metas);
          }
        }
      },
      onBufferedLow: (channelIndex) => {
        for (const s of rt.sends.values()) s.onBufferedLow(channelIndex);
      },
    });
    rt.link = link;

    const queued = rt.pendingSignals;
    rt.pendingSignals = [];
    for (const s of queued) link.handleSignal(s);
  }

  #removePeer(id: PeerId): void {
    const rt = this.#peers.get(id);
    if (!rt) return;
    this.#peers.delete(id);
    this.#disposePeer(rt);
  }

  #disposePeer(rt: PeerRuntime): void {
    for (const s of rt.sends.values()) s.destroy();
    for (const r of rt.recvs.values()) r.destroy();
    rt.sends.clear();
    rt.recvs.clear();
    rt.offers.clear();
    rt.link?.close();
    rt.link = null;
  }

  /**
   * 拆掉全部 peer 连接。
   *
   * 必须逐个 emit `peer:left` —— 只 dispose 不发事件的话,UI 那边这些 peer
   * 会一直挂在列表里(重连重入房、或换房间时就会看到幽灵设备)。
   */
  #teardownPeers(): void {
    for (const rt of this.#peers.values()) {
      const id = rt.peer.id;
      this.#disposePeer(rt);
      this.#emitter.emit("peer:left", { id });
    }
    this.#peers.clear();
  }

  // ── 传输 ──────────────────────────────────────────────

  #startSend(
    rt: PeerRuntime,
    batchId: string,
    files: File[],
    metas: FileMeta[],
  ): void {
    const link = rt.link;
    if (!link || !link.ready) return; // 未就绪的 peer 在 onReady 时补发
    if (rt.sends.has(batchId)) return;
    const peerId = rt.peer.id;

    // §3.3:该方向已有活跃批次 → 入队,等前一批走完再发 offer_files。
    // 注意这只串行化「发送」方向;接收方向独立,双向同时互传不受影响。
    if (rt.sends.size > 0) {
      if (!rt.sendQueue.includes(batchId)) rt.sendQueue.push(batchId);
      this.#emitQueuePositions(rt);
      return;
    }

    const session = new SendSession(batchId, files, metas, link, {
      onProgress: (sent, total, bps) =>
        this.#emitter.emit("batch:progress", {
          batchId,
          peerId,
          sent,
          total,
          bps,
        }),
      onFileProgress: (fileId, sent, total) =>
        this.#emitter.emit("file:progress", {
          batchId,
          peerId,
          fileId,
          received: sent,
          total,
        }),
      onDone: () => {
        this.#emitter.emit("batch:done", { batchId, peerId });
        rt.sends.delete(batchId);
        this.#drainSendQueue(rt);
      },
      onFailed: (reason) => {
        this.#emitter.emit("batch:failed", { batchId, peerId, reason });
        rt.sends.delete(batchId);
        this.#drainSendQueue(rt);
      },
    });
    rt.sends.set(batchId, session);
    session.offer();
  }

  /** 前一批结束后启动队首。批次可能已被 cancel,跳过即可。 */
  #drainSendQueue(rt: PeerRuntime): void {
    if (this.#destroyed) return;
    while (rt.sends.size === 0 && rt.sendQueue.length > 0) {
      const next = rt.sendQueue.shift();
      if (next === undefined) break;
      const pending = this.#batches.get(next);
      if (!pending) continue; // 已取消
      this.#startSend(rt, next, pending.files, pending.metas);
    }
    this.#emitQueuePositions(rt);
  }

  /** 队列变动后重播每个排队批次的位次,UI 据此显示「前面还有 N 个」 */
  #emitQueuePositions(rt: PeerRuntime): void {
    rt.sendQueue.forEach((batchId, i) => {
      this.#emitter.emit("batch:queued", {
        batchId,
        peerId: rt.peer.id,
        position: i + 1,
      });
    });
  }

  #onCtrl(rt: PeerRuntime, msg: CtrlMsg): void {
    const peerId = rt.peer.id;
    switch (msg.t) {
      case "offer_files":
        rt.offers.set(msg.batchId, msg.files);
        this.#emitter.emit("batch:incoming", {
          from: peerId,
          batchId: msg.batchId,
          files: msg.files,
        });
        break;

      case "accept_batch":
        rt.sends.get(msg.batchId)?.onAccept();
        break;

      case "reject_batch":
        rt.sends.get(msg.batchId)?.onReject(msg.reason);
        break;

      case "cancel_batch": {
        rt.sends.get(msg.batchId)?.onCancel();
        rt.sends.delete(msg.batchId);
        rt.recvs.get(msg.batchId)?.onCancel();
        rt.recvs.get(msg.batchId)?.destroy();
        rt.recvs.delete(msg.batchId);
        rt.offers.delete(msg.batchId);
        break;
      }

      case "file_start":
        for (const r of rt.recvs.values()) r.onFileStart(msg.fileId);
        break;

      case "file_complete":
        for (const r of rt.recvs.values()) r.onFileComplete(msg.fileId, msg.hash);
        break;

      case "batch_complete":
        rt.recvs.get(msg.batchId)?.onBatchComplete();
        break;

      case "file_verified":
        for (const s of rt.sends.values()) s.onVerified(msg.fileId);
        break;

      case "file_failed":
        for (const s of rt.sends.values()) s.onFailedFile(msg.fileId, msg.reason);
        break;

      case "text":
        this.#emitter.emit("text:received", {
          from: peerId,
          id: msg.id,
          body: msg.body,
          at: msg.at,
        });
        break;

      case "ping":
      case "pong":
        // PeerLink 内部已处理
        break;
    }
  }
}

function randomId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createEngine(url?: string): Engine {
  return new EngineImpl(url);
}
