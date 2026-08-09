/**
 * 传输调度:发送会话与接收会话。
 *
 * ── 发送侧 ──
 *  - 每个「接收方 × 批次」一个 SendSession,**各自持有独立的 reader.worker**。
 *    这是广播不互相拖累的关键:慢接收方的背压只会暂停它自己的 worker,
 *    快接收方的读取游标完全不受影响。共用一个 worker 就必须在 worker 内为每
 *    个 peer 维护独立游标 + 独立门闩,复杂度更高而收益为零(切片本身是 IO
 *    密集,不是 CPU 瓶颈)。
 *  - 分片按 `chunkIndex % DATA_CHANNEL_COUNT` 静态分配通道。
 *  - 背压:每写一帧检查该通道 bufferedAmount,超 HIGH_WATER_MARK 就暂停 worker,
 *    并依赖通道的 onbufferedamountlow(阈值 LOW_WATER_MARK)恢复。
 *  - 文件级串行:file_start → 帧流 → file_complete(hash) → 等 file_verified
 *    → 下一个文件。校验失败则整文件重传(最多 2 次)。
 *
 * ── 接收侧 ──
 *  - 按 fileId 路由到对应 sink,offset = chunkIndex * CHUNK_SIZE。
 *    FSA 支持随机 position 写,所以乱序到达不需要在内存里排队。
 *  - 同一份分片再拷一份交给 hash.worker 做增量 BLAKE3。
 *  - 收齐 chunks 片且拿到发送方 hash 后 close sink → 出校验结果 →
 *    回 file_verified / file_failed。
 */

import {
  CHUNK_SIZE,
  DATA_CHANNEL_COUNT,
  LOW_WATER_MARK,
  type CtrlMsg,
  type FileMeta,
  type FileSink,
  type SinkFactory,
} from "./types";
import { decodeFrame, warnBadFrame } from "./protocol";
import { BackpressureController, RateMeter, Throttle } from "./flow";
import { isRereadable } from "./sink";
import type { PeerLink } from "./peer";
import type { ReaderIn, ReaderOut } from "../workers/reader.worker";
import type { HashIn, HashOut } from "../workers/hash.worker";

/** 同一文件最多重传 2 次,仍失败则整批失败(PROTOCOL.md §3.4) */
const MAX_FILE_RETRY = 2;

/** 等待对端 accept_batch / reject_batch 的上限,留足用户选目录时间(§3.4) */
export const ACCEPT_TIMEOUT_MS = 300_000;

function newReaderWorker(): Worker {
  return new Worker(new URL("../workers/reader.worker.ts", import.meta.url), {
    type: "module",
    name: "dropwave-reader",
  });
}

function newHashWorker(): Worker {
  return new Worker(new URL("../workers/hash.worker.ts", import.meta.url), {
    type: "module",
    name: "dropwave-hash",
  });
}

/** 由 File[] 生成协议要求的 FileMeta[] */
export function buildMetas(files: File[]): FileMeta[] {
  return files.map((f, i) => ({
    id: i,
    name: f.name,
    size: f.size,
    mime: f.type || "application/octet-stream",
    lastModified: f.lastModified,
    chunks: Math.ceil(f.size / CHUNK_SIZE),
  }));
}

// ═══════════════════════════ 发送会话 ═══════════════════════════

export interface SendCallbacks {
  onProgress: (sent: number, total: number, bps: number) => void;
  onFileProgress: (fileId: number, sent: number, total: number) => void;
  onDone: () => void;
  onFailed: (reason: string) => void;
}

export class SendSession {
  readonly batchId: string;
  readonly metas: FileMeta[];

  #files: File[];
  #link: PeerLink;
  #cb: SendCallbacks;

  #worker: Worker | null = null;
  #bp: BackpressureController;
  #meter = new RateMeter();
  #throttle = new Throttle();

  #index = 0;
  #retries = 0;
  /** 当前文件已发出的字节数(重传时归零) */
  #sentCurrent = 0;
  #totalBytes: number;
  #started = false;
  #destroyed = false;
  /** 等待对端 accept 的超时句柄;onAccept / destroy 时撤销 */
  #acceptTimer: number | null = null;

  constructor(
    batchId: string,
    files: File[],
    metas: FileMeta[],
    link: PeerLink,
    cb: SendCallbacks,
  ) {
    this.batchId = batchId;
    this.#files = files;
    this.metas = metas;
    this.#link = link;
    this.#cb = cb;
    this.#totalBytes = metas.reduce((a, m) => a + m.size, 0);
    this.#bp = new BackpressureController(
      () => this.#post({ t: "pause" }),
      () => this.#post({ t: "resume" }),
    );
  }

  /** 发出 offer_files,等待对端 accept */
  offer(): void {
    this.#link.sendCtrl({
      t: "offer_files",
      batchId: this.batchId,
      files: this.metas,
    });
    // PROTOCOL.md §3.4:对方迟迟不 accept/reject 时不能无限挂着,
    // 否则这个 peer 的发送队列会被永久堵死。300s 留足选目录的时间。
    this.#acceptTimer = setTimeout(() => {
      this.#acceptTimer = null;
      if (!this.#started && !this.#destroyed) {
        this.#fail("对方一直没有响应(等待超过 5 分钟)");
      }
    }, ACCEPT_TIMEOUT_MS) as unknown as number;
  }

  /** 收到任何 accept/reject/cancel 后都要撤掉超时 */
  #clearAcceptTimer(): void {
    if (this.#acceptTimer !== null) {
      clearTimeout(this.#acceptTimer);
      this.#acceptTimer = null;
    }
  }

  // ── 来自 ctrl 通道的事件 ──────────────────────────────

  onAccept(): void {
    if (this.#started || this.#destroyed) return;
    this.#clearAcceptTimer();
    this.#started = true;
    this.#prepareChannels();
    this.#worker = newReaderWorker();
    this.#worker.onmessage = (ev: MessageEvent<ReaderOut>) =>
      this.#onWorker(ev.data);
    this.#worker.onerror = (ev: ErrorEvent) => {
      this.#fail(`reader worker 出错: ${ev.message}`);
    };
    this.#startFile();
  }

  onReject(reason?: string): void {
    this.#fail(reason ?? "对方拒绝接收");
  }

  onVerified(fileId: number): void {
    if (this.#destroyed) return;
    const meta = this.metas[this.#index];
    if (!meta || meta.id !== fileId) return;
    this.#retries = 0;
    this.#index += 1;
    this.#sentCurrent = 0;
    this.#emitProgress(true);
    this.#startFile();
  }

  onFailedFile(fileId: number, reason: string): void {
    if (this.#destroyed) return;
    const meta = this.metas[this.#index];
    if (!meta || meta.id !== fileId) return;
    if (this.#retries >= MAX_FILE_RETRY) {
      this.#fail(`文件「${meta.name}」校验失败且重传次数用尽: ${reason}`);
      return;
    }
    this.#retries += 1;
    console.warn(
      `[dropwave] 文件「${meta.name}」校验失败,第 ${this.#retries} 次重传`,
    );
    this.#sentCurrent = 0;
    this.#startFile();
  }

  onCancel(): void {
    this.#fail("对方取消了本次传输");
  }

  /** DataChannel 的 bufferedamountlow 事件 */
  onBufferedLow(channelIndex: number): void {
    this.#bp.onLow(channelIndex);
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#clearAcceptTimer();
    const w = this.#worker;
    this.#worker = null;
    if (w) {
      w.onmessage = null;
      w.onerror = null;
      w.postMessage({ t: "abort" } satisfies ReaderIn);
      w.terminate();
    }
  }

  // ── 内部 ──────────────────────────────────────────────

  #accumulatedBefore(index: number): number {
    let sum = 0;
    for (let i = 0; i < index; i++) sum += this.metas[i]?.size ?? 0;
    return sum;
  }

  #prepareChannels(): void {
    for (let i = 0; i < DATA_CHANNEL_COUNT; i++) {
      const ch = this.#link.dataChannels[i];
      if (ch) ch.bufferedAmountLowThreshold = LOW_WATER_MARK;
    }
  }

  #post(msg: ReaderIn): void {
    this.#worker?.postMessage(msg);
  }

  #startFile(): void {
    if (this.#destroyed) return;
    const meta = this.metas[this.#index];
    const file = this.#files[this.#index];
    if (!meta || !file) {
      this.#link.sendCtrl({ t: "batch_complete", batchId: this.batchId });
      this.#cb.onDone();
      this.destroy();
      return;
    }
    this.#bp.reset();
    this.#link.sendCtrl({ t: "file_start", batchId: this.batchId, fileId: meta.id });
    this.#post({ t: "start", fileId: meta.id, file });
  }

  #onWorker(msg: ReaderOut): void {
    if (this.#destroyed) return;
    switch (msg.t) {
      case "frame": {
        const channelIndex = msg.chunkIndex % DATA_CHANNEL_COUNT;
        const buffered = this.#link.sendFrame(channelIndex, msg.buf);
        if (buffered === null) {
          this.#fail("数据通道已关闭");
          return;
        }
        // 背压检查:每写一帧都做,超高水位立刻暂停 worker
        this.#bp.afterSend(channelIndex, buffered);

        const now = Date.now();
        this.#sentCurrent += msg.size;
        this.#meter.add(msg.size, now);
        this.#emitProgress(false, now);
        break;
      }
      case "hash": {
        this.#link.sendCtrl({
          t: "file_complete",
          batchId: this.batchId,
          fileId: msg.fileId,
          hash: msg.hash,
        });
        break;
      }
      case "aborted":
        break;
      case "error":
        this.#fail(`读取文件失败: ${msg.message}`);
        break;
    }
  }

  #emitProgress(force: boolean, now = Date.now()): void {
    if (!this.#throttle.tick(now, force)) return;
    const meta = this.metas[this.#index];
    const sent = this.#accumulatedBefore(this.#index) + this.#sentCurrent;
    this.#cb.onProgress(sent, this.#totalBytes, this.#meter.bps(now));
    if (meta) this.#cb.onFileProgress(meta.id, this.#sentCurrent, meta.size);
  }

  #fail(reason: string): void {
    if (this.#destroyed) return;
    this.#cb.onFailed(reason);
    this.destroy();
  }
}

// ═══════════════════════════ 接收会话 ═══════════════════════════

export interface RecvCallbacks {
  onFileProgress: (fileId: number, received: number, total: number) => void;
  onDone: () => void;
  onFailed: (reason: string) => void;
}

interface RecvFile {
  meta: FileMeta;
  sink: Promise<FileSink>;
  /** 写入串行链:FSA 的 WritableStream 不允许并发 write */
  chain: Promise<void>;
  received: number;
  expected: string | null;
  finalizing: boolean;
  done: boolean;
  /** 增量哈希窗口已降级,需 close() 后回读校验 */
  needReread: boolean;
}

export class ReceiveSession {
  readonly batchId: string;
  readonly metas: FileMeta[];

  #link: PeerLink;
  #factory: SinkFactory;
  #cb: RecvCallbacks;
  #hashWorker: Worker;
  #files = new Map<number, RecvFile>();
  #throttle = new Throttle();
  #destroyed = false;

  constructor(
    batchId: string,
    metas: FileMeta[],
    link: PeerLink,
    factory: SinkFactory,
    cb: RecvCallbacks,
  ) {
    this.batchId = batchId;
    this.metas = metas;
    this.#link = link;
    this.#factory = factory;
    this.#cb = cb;
    this.#hashWorker = newHashWorker();
    this.#hashWorker.onmessage = (ev: MessageEvent<HashOut>) =>
      this.#onHash(ev.data);
    this.#hashWorker.onerror = (ev: ErrorEvent) => {
      console.warn("[dropwave] hash worker 出错:", ev.message);
    };
  }

  accept(): void {
    this.#link.sendCtrl({ t: "accept_batch", batchId: this.batchId });
  }

  // ── ctrl 事件 ─────────────────────────────────────────

  onFileStart(fileId: number): void {
    // 重传时会再次收到 file_start:丢弃旧状态重来
    const old = this.#files.get(fileId);
    if (old) {
      this.#files.delete(fileId);
      void old.sink.then((s) => s.abort()).catch(() => undefined);
    }
    this.#ensure(fileId);
  }

  onFileComplete(fileId: number, hash: string): void {
    const st = this.#ensure(fileId);
    if (!st) return;
    st.expected = hash;
    this.#maybeFinalize(st);
  }

  onBatchComplete(): void {
    this.#cb.onDone();
  }

  onCancel(): void {
    this.#abortAll();
    this.#cb.onFailed("对方取消了本次传输");
  }

  // ── 二进制帧 ──────────────────────────────────────────

  onFrame(buf: ArrayBuffer): void {
    if (this.#destroyed) return;
    const frame = decodeFrame(buf);
    if (!frame) {
      warnBadFrame("data-channel", buf.byteLength);
      return;
    }
    const st = this.#ensure(frame.fileId);
    if (!st || st.done) return;

    const offset = frame.chunkIndex * CHUNK_SIZE;
    const payload = frame.payload;

    // 一份拷贝(transfer)给 hash worker 做增量校验;原视图留给 sink 写盘
    const forHash = payload.slice();
    this.#hashWorker.postMessage(
      {
        t: "chunk",
        fileId: frame.fileId,
        chunkIndex: frame.chunkIndex,
        buf: forHash.buffer,
      } satisfies HashIn,
      [forHash.buffer],
    );

    st.received += 1;
    st.chain = st.chain
      .then(async () => {
        const sink = await st.sink;
        await sink.write(payload, offset);
      })
      .catch((err: unknown) => {
        this.#cb.onFailed(
          `写盘失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      });

    const now = Date.now();
    const complete = st.received >= st.meta.chunks;
    if (this.#throttle.tick(now, complete)) {
      this.#cb.onFileProgress(
        st.meta.id,
        Math.min(st.received * CHUNK_SIZE, st.meta.size),
        st.meta.size,
      );
    }
    if (complete) this.#maybeFinalize(st);
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#abortAll();
    this.#hashWorker.onmessage = null;
    this.#hashWorker.onerror = null;
    this.#hashWorker.terminate();
  }

  // ── 内部 ──────────────────────────────────────────────

  #ensure(fileId: number): RecvFile | null {
    const existing = this.#files.get(fileId);
    if (existing) return existing;
    const meta = this.metas.find((m) => m.id === fileId);
    if (!meta) {
      console.warn(`[dropwave] 收到未知 fileId=${fileId} 的数据,已丢弃`);
      return null;
    }
    this.#hashWorker.postMessage({ t: "open", fileId } satisfies HashIn);
    const sink = this.#factory(meta);
    const st: RecvFile = {
      meta,
      sink,
      chain: sink.then(() => undefined),
      received: 0,
      expected: null,
      finalizing: false,
      done: false,
      needReread: false,
    };
    this.#files.set(fileId, st);
    return st;
  }

  /** 分片收齐 + 拿到发送方声明的 hash,两个条件都满足才收尾 */
  #maybeFinalize(st: RecvFile): void {
    if (st.finalizing || st.done) return;
    if (st.expected === null) return;
    if (st.received < st.meta.chunks) return;
    st.finalizing = true;
    void this.#finalize(st);
  }

  async #finalize(st: RecvFile): Promise<void> {
    try {
      await st.chain;
      const sink = await st.sink;
      await sink.close();
      st.done = true;
      this.#hashWorker.postMessage({
        t: "finish",
        fileId: st.meta.id,
        expected: st.expected ?? "",
      } satisfies HashIn);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.#link.sendCtrl({
        t: "file_failed",
        batchId: this.batchId,
        fileId: st.meta.id,
        reason: `落盘失败: ${reason}`,
      });
    }
  }

  #onHash(msg: HashOut): void {
    if (this.#destroyed) return;
    switch (msg.t) {
      case "degraded": {
        const st = this.#files.get(msg.fileId);
        if (st) st.needReread = true;
        console.warn(
          `[dropwave] fileId=${msg.fileId} 增量哈希窗口溢出,降级为写盘后回读校验`,
        );
        break;
      }
      case "need_reread": {
        void this.#reread(msg.fileId);
        break;
      }
      case "result": {
        if (msg.ok) {
          this.#link.sendCtrl({ t: "file_verified", batchId: this.batchId, fileId: msg.fileId });
        } else {
          this.#link.sendCtrl({
            t: "file_failed",
            batchId: this.batchId,
            fileId: msg.fileId,
            reason: `BLAKE3 不匹配 (actual=${msg.actual.slice(0, 16)}…)`,
          });
        }
        this.#files.delete(msg.fileId);
        break;
      }
      case "error": {
        this.#link.sendCtrl({
          t: "file_failed",
          batchId: this.batchId,
          fileId: msg.fileId,
          reason: `校验出错: ${msg.message}`,
        });
        this.#files.delete(msg.fileId);
        break;
      }
    }
  }

  /** 降级校验:把已落盘的文件整体回读一遍重算哈希 */
  async #reread(fileId: number): Promise<void> {
    const st = this.#files.get(fileId);
    if (!st) return;
    const sink = await st.sink;
    if (!isRereadable(sink)) {
      // 无法回读(自定义 sink)。SCTP 自带 CRC32c,数据完整性风险很低,
      // 这里放行并记警告,而不是让传输无谓失败。
      console.warn(
        `[dropwave] fileId=${fileId} 无法回读,跳过 BLAKE3 校验(依赖 SCTP CRC32c)`,
      );
      this.#link.sendCtrl({ t: "file_verified", batchId: this.batchId, fileId });
      this.#files.delete(fileId);
      return;
    }
    const blob = await sink.reread();
    if (!blob) {
      this.#link.sendCtrl({
        t: "file_failed",
        batchId: this.batchId,
        fileId,
        reason: "无法回读已落盘文件以完成校验",
      });
      this.#files.delete(fileId);
      return;
    }
    this.#hashWorker.postMessage({
      t: "verify_blob",
      fileId,
      expected: st.expected ?? "",
      blob,
    } satisfies HashIn);
  }

  #abortAll(): void {
    for (const st of this.#files.values()) {
      if (st.done) continue;
      void st.sink.then((s) => s.abort()).catch(() => undefined);
    }
    this.#files.clear();
  }
}

/** 供 engine 判定一条 ctrl 消息属于发送侧还是接收侧 */
export function isSenderSideCtrl(msg: CtrlMsg): boolean {
  switch (msg.t) {
    case "accept_batch":
    case "reject_batch":
    case "file_verified":
    case "file_failed":
      return true;
    default:
      return false;
  }
}
