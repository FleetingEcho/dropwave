/**
 * PeerLink —— 单条 RTCPeerConnection 的封装,严格实现 W3C Perfect Negotiation。
 *
 * 为什么必须是 Perfect Negotiation:双向同时发文件时两端可能同时触发
 * `negotiationneeded` 并各自 setLocalDescription(offer),造成 glare。
 * 标准解法是给双方分配固定的 polite / impolite 角色:
 *   - impolite:遇到冲突的远端 offer 直接忽略,坚持自己的
 *   - polite  :遇到冲突则隐式回滚(setRemoteDescription 在 have-local-offer
 *               状态下会自动 rollback),接受对方的
 * 角色由 PeerId 字典序决定(较小者 polite),双方独立算出同一结论,无需协商。
 *
 * 通道:impolite 方创建 `ctrl` + `data-0..3`;polite 方通过 ondatachannel 收集。
 * 两侧都要等 5 条通道全部 open 才算「就绪」。
 */

import { DATA_CHANNEL_COUNT, type CtrlMsg, type PeerId } from "./types";
import type { IceServer, PeerState, SignalData } from "./types";
import { decodeCtrl, encodeCtrl } from "./protocol";

/** polite 判定:PeerId 字典序较小者为 polite。纯函数,可单测。 */
export function isPolite(selfId: PeerId, remoteId: PeerId): boolean {
  return selfId < remoteId;
}

export const CTRL_LABEL = "ctrl";
export const dataLabel = (i: number): string => `data-${i}`;

/** 连接类型复查间隔:ICE 可能在传输中重新选路(如从 relay 升级为直连) */
const STATS_PROBE_INTERVAL_MS = 5000;

export interface PeerLinkCallbacks {
  sendSignal: (data: SignalData) => void;
  onState: (state: PeerState) => void;
  onCtrl: (msg: CtrlMsg) => void;
  /** 二进制帧;`channelIndex` 是 data-N 的 N */
  onData: (frame: ArrayBuffer, channelIndex: number) => void;
  /** 5 条通道全部 open */
  onReady: () => void;
  /** 通道 bufferedAmount 降到低水位 */
  onBufferedLow: (channelIndex: number) => void;
}

export class PeerLink {
  readonly remoteId: PeerId;
  readonly polite: boolean;

  #pc: RTCPeerConnection;
  #cb: PeerLinkCallbacks;
  #closed = false;

  // ── Perfect Negotiation 状态 ──
  #makingOffer = false;
  #ignoreOffer = false;
  #isSettingRemoteAnswerPending = false;
  /** 信令处理串行化,避免并发 setRemoteDescription 打乱状态机 */
  #chain: Promise<void> = Promise.resolve();

  // ── 通道 ──
  #ctrl: RTCDataChannel | null = null;
  #data: (RTCDataChannel | null)[] = new Array(DATA_CHANNEL_COUNT).fill(null);
  #ready = false;

  // ── 连接类型探测 ──
  #probeTimer: ReturnType<typeof setInterval> | null = null;
  #state: PeerState = "connecting";

  constructor(
    selfId: PeerId,
    remoteId: PeerId,
    iceServers: IceServer[],
    cb: PeerLinkCallbacks,
  ) {
    this.remoteId = remoteId;
    this.polite = isPolite(selfId, remoteId);
    this.#cb = cb;
    this.#pc = new RTCPeerConnection({
      iceServers: iceServers as RTCIceServer[],
      bundlePolicy: "max-bundle",
    });
    this.#wire();
    if (!this.polite) this.#createChannels();
  }

  get ready(): boolean {
    return this.#ready;
  }
  get state(): PeerState {
    return this.#state;
  }
  /** 供 transfer 层读取 bufferedAmount / 发送二进制帧 */
  get dataChannels(): (RTCDataChannel | null)[] {
    return this.#data;
  }

  // ── 发送 ──────────────────────────────────────────────

  sendCtrl(msg: CtrlMsg): boolean {
    const ch = this.#ctrl;
    if (!ch || ch.readyState !== "open") return false;
    ch.send(encodeCtrl(msg));
    return true;
  }

  /** 返回该通道写入后的 bufferedAmount;通道不可用返回 null */
  sendFrame(channelIndex: number, frame: ArrayBuffer): number | null {
    const ch = this.#data[channelIndex];
    if (!ch || ch.readyState !== "open") return null;
    ch.send(frame);
    return ch.bufferedAmount;
  }

  bufferedAmount(channelIndex: number): number {
    return this.#data[channelIndex]?.bufferedAmount ?? 0;
  }

  // ── 信令入口 ──────────────────────────────────────────

  /** 收到来自远端的 SignalData。内部串行处理。 */
  handleSignal(data: SignalData): void {
    this.#chain = this.#chain
      .then(() => this.#handleSignal(data))
      .catch((err: unknown) => {
        console.error("[dropwave] 处理信令失败:", err);
      });
  }

  async #handleSignal(data: SignalData): Promise<void> {
    if (this.#closed) return;
    const pc = this.#pc;

    if (data.kind === "description") {
      const description = data.description;
      // W3C 标准判定:自己没在造 offer,且信令状态稳定(或正在落 answer)
      const readyForOffer =
        !this.#makingOffer &&
        (pc.signalingState === "stable" || this.#isSettingRemoteAnswerPending);
      const offerCollision = description.type === "offer" && !readyForOffer;

      this.#ignoreOffer = !this.polite && offerCollision;
      if (this.#ignoreOffer) return;

      this.#isSettingRemoteAnswerPending = description.type === "answer";
      // polite 方在 have-local-offer 状态下 setRemoteDescription(offer) 会隐式回滚
      await pc.setRemoteDescription(description);
      this.#isSettingRemoteAnswerPending = false;

      if (description.type === "offer") {
        await pc.setLocalDescription();
        const local = pc.localDescription;
        if (local) {
          this.#cb.sendSignal({ kind: "description", description: local });
        }
      }
      return;
    }

    // candidate
    try {
      if (data.candidate) await pc.addIceCandidate(data.candidate);
      else await pc.addIceCandidate();
    } catch (err) {
      // 忽略 offer 期间收到的 candidate 注定失败,属于预期;其余情况必须抛出
      if (!this.#ignoreOffer) throw err;
    }
  }

  // ── 生命周期 ──────────────────────────────────────────

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopProbe();

    const pc = this.#pc;
    pc.onnegotiationneeded = null;
    pc.onicecandidate = null;
    pc.oniceconnectionstatechange = null;
    pc.onconnectionstatechange = null;
    pc.ondatachannel = null;

    for (const ch of [this.#ctrl, ...this.#data]) {
      if (!ch) continue;
      ch.onopen = null;
      ch.onclose = null;
      ch.onerror = null;
      ch.onmessage = null;
      ch.onbufferedamountlow = null;
      try {
        ch.close();
      } catch {
        /* 已关闭 */
      }
    }
    this.#ctrl = null;
    this.#data = new Array(DATA_CHANNEL_COUNT).fill(null);
    this.#ready = false;

    try {
      pc.close();
    } catch {
      /* 已关闭 */
    }
    this.#setState("closed");
  }

  // ── 内部装配 ──────────────────────────────────────────

  #wire(): void {
    const pc = this.#pc;

    pc.onnegotiationneeded = () => {
      this.#chain = this.#chain
        .then(async () => {
          if (this.#closed) return;
          try {
            this.#makingOffer = true;
            await pc.setLocalDescription();
            const local = pc.localDescription;
            if (local) {
              this.#cb.sendSignal({ kind: "description", description: local });
            }
          } finally {
            this.#makingOffer = false;
          }
        })
        .catch((err: unknown) => {
          console.error("[dropwave] negotiationneeded 失败:", err);
        });
    };

    pc.onicecandidate = (ev) => {
      if (this.#closed) return;
      this.#cb.sendSignal({
        kind: "candidate",
        candidate: ev.candidate ? ev.candidate.toJSON() : null,
      });
    };

    pc.onconnectionstatechange = () => {
      if (this.#closed) return;
      switch (pc.connectionState) {
        case "connected":
          void this.#probe();
          this.#startProbe();
          break;
        case "failed":
          this.#stopProbe();
          this.#setState("failed");
          break;
        case "closed":
          this.#stopProbe();
          this.#setState("closed");
          break;
        case "disconnected":
          this.#setState("connecting");
          break;
        default:
          break;
      }
    };

    pc.ondatachannel = (ev) => {
      this.#adopt(ev.channel);
    };
  }

  /** impolite 方创建全部 5 条通道 */
  #createChannels(): void {
    const pc = this.#pc;
    this.#adopt(pc.createDataChannel(CTRL_LABEL, { ordered: true }));
    for (let i = 0; i < DATA_CHANNEL_COUNT; i++) {
      this.#adopt(pc.createDataChannel(dataLabel(i), { ordered: true }));
    }
  }

  #adopt(ch: RTCDataChannel): void {
    if (ch.label === CTRL_LABEL) {
      this.#ctrl = ch;
      ch.onmessage = (ev: MessageEvent<unknown>) => {
        if (typeof ev.data !== "string") return;
        const msg = decodeCtrl(ev.data);
        if (!msg) {
          console.warn("[dropwave] 丢弃非法控制消息");
          return;
        }
        if (msg.t === "ping") {
          this.sendCtrl({ t: "pong" });
          return;
        }
        if (msg.t === "pong") return;
        this.#cb.onCtrl(msg);
      };
    } else {
      const idx = parseDataLabel(ch.label);
      if (idx === null) {
        console.warn(`[dropwave] 未知通道标签:${ch.label}`);
        ch.close();
        return;
      }
      ch.binaryType = "arraybuffer";
      ch.bufferedAmountLowThreshold = 0; // 由 transfer 层按 LOW_WATER_MARK 覆写
      this.#data[idx] = ch;
      ch.onmessage = (ev: MessageEvent<unknown>) => {
        if (ev.data instanceof ArrayBuffer) this.#cb.onData(ev.data, idx);
      };
      ch.onbufferedamountlow = () => this.#cb.onBufferedLow(idx);
    }

    ch.onopen = () => this.#checkReady();
    ch.onclose = () => {
      this.#ready = false;
    };
    ch.onerror = () => {
      console.warn(`[dropwave] 通道错误:${ch.label}`);
    };
    // createDataChannel 同步返回时可能已经是 open(极少见),补一次检查
    if (ch.readyState === "open") this.#checkReady();
  }

  #checkReady(): void {
    if (this.#ready || this.#closed) return;
    if (this.#ctrl?.readyState !== "open") return;
    for (let i = 0; i < DATA_CHANNEL_COUNT; i++) {
      if (this.#data[i]?.readyState !== "open") return;
    }
    this.#ready = true;
    this.#cb.onReady();
  }

  // ── 连接类型探测 ──────────────────────────────────────

  #startProbe(): void {
    if (this.#probeTimer !== null) return;
    this.#probeTimer = setInterval(() => {
      void this.#probe();
    }, STATS_PROBE_INTERVAL_MS);
  }

  #stopProbe(): void {
    if (this.#probeTimer !== null) {
      clearInterval(this.#probeTimer);
      this.#probeTimer = null;
    }
  }

  /**
   * 通过 getStats() 判断当前实际走的是直连还是 TURN 中继:
   * 找 state === "succeeded" 的 candidate-pair,取其 local candidate 的
   * candidateType,relay ⇒ relayed,否则 direct。
   */
  async #probe(): Promise<void> {
    if (this.#closed) return;
    try {
      const report = await this.#pc.getStats();
      const kind = classifyStats(report);
      if (kind) this.#setState(kind);
    } catch (err) {
      console.warn("[dropwave] getStats 失败:", err);
    }
  }

  #setState(next: PeerState): void {
    if (this.#state === next) return;
    this.#state = next;
    this.#cb.onState(next);
  }
}

// ─────────────────────────── 辅助纯函数 ───────────────────────────

/** `data-2` → 2;非法返回 null */
export function parseDataLabel(label: string): number | null {
  if (!label.startsWith("data-")) return null;
  const n = Number(label.slice(5));
  if (!Number.isInteger(n) || n < 0 || n >= DATA_CHANNEL_COUNT) return null;
  return n;
}

interface StatEntry {
  type?: unknown;
  state?: unknown;
  nominated?: unknown;
  id?: unknown;
  localCandidateId?: unknown;
  candidateType?: unknown;
}

/**
 * 从 RTCStatsReport 里判定连接类型。抽成纯函数以便用假 report 单测。
 * 找不到成功的 candidate-pair 返回 null(保持当前状态不变)。
 */
export function classifyStats(
  report: ReadonlyMap<string, unknown>,
): "direct" | "relayed" | null {
  const byId = new Map<string, StatEntry>();
  let pair: StatEntry | null = null;

  for (const [id, raw] of report) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as StatEntry;
    byId.set(id, entry);
    if (entry.type === "candidate-pair" && entry.state === "succeeded") {
      // 优先选 nominated 的那一对
      if (!pair || entry.nominated === true) pair = entry;
    }
  }
  if (!pair) return null;

  const localId = pair.localCandidateId;
  if (typeof localId !== "string") return null;
  const local = byId.get(localId);
  if (!local) return null;
  return local.candidateType === "relay" ? "relayed" : "direct";
}
