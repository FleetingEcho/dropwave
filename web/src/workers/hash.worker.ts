/**
 * 接收侧 Worker:增量 BLAKE3 校验。
 *
 * ── 核心难点 ──
 * 4 条 DataChannel 并行送分片,通道之间无顺序保证,所以分片**乱序到达**;
 * 而 BLAKE3 流式哈希要求严格按字节顺序 update()。
 *
 * ── 解法与取舍 ──
 * 用 ReorderWindow(见 core/reorder.ts)维护一个按 chunkIndex 排序的滑动窗口:
 * 只有连续前缀就绪时才把分片按序喂给 hasher,前面有空洞的先缓存。
 *
 * 缓存有 32 MiB 上限。超限即进入 **degraded**:丢掉全部缓存、停止增量哈希,
 * 并通知主线程改走「文件 close() 后整体回读一遍再算哈希」的降级路径
 * (verify_blob 消息)。
 *
 * 取舍理由:窗口无上限的话,一条慢通道就能让内存无限膨胀,传大文件必 OOM;
 * 有上限则内存恒定,代价只是罕见情况下多一次全量读盘。我们选内存安全。
 */

import { createBLAKE3, type IHasher } from "hash-wasm";
import { ReorderWindow } from "../core/reorder";

export type HashIn =
  | { t: "open"; fileId: number }
  | { t: "chunk"; fileId: number; chunkIndex: number; buf: ArrayBuffer }
  /** 发送方声明了 hash,且本地分片已收齐 → 出结果 */
  | { t: "finish"; fileId: number; expected: string }
  /** 降级路径:主线程把落盘后的文件整体回读进来重算 */
  | { t: "verify_blob"; fileId: number; expected: string; blob: Blob }
  | { t: "close"; fileId: number };

export type HashOut =
  | { t: "result"; fileId: number; ok: boolean; actual: string }
  /** 增量窗口溢出,主线程需在 close() 后调用 verify_blob */
  | { t: "degraded"; fileId: number }
  | { t: "need_reread"; fileId: number }
  | { t: "error"; fileId: number; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

interface FileState {
  hasher: Promise<IHasher>;
  window: ReorderWindow;
  /** 串行化队列:hasher 是异步创建的,且 update 必须严格按序 */
  chain: Promise<void>;
  degradedNotified: boolean;
}

const files = new Map<number, FileState>();

function post(msg: HashOut): void {
  ctx.postMessage(msg);
}

async function freshHasher(): Promise<IHasher> {
  const h = await createBLAKE3();
  h.init();
  return h;
}

function ensure(fileId: number): FileState {
  let st = files.get(fileId);
  if (!st) {
    st = {
      hasher: freshHasher(),
      window: new ReorderWindow(),
      chain: Promise.resolve(),
      degradedNotified: false,
    };
    files.set(fileId, st);
  }
  return st;
}

function enqueue(st: FileState, fileId: number, job: () => Promise<void>): void {
  st.chain = st.chain.then(job).catch((err: unknown) => {
    post({
      t: "error",
      fileId,
      message: err instanceof Error ? err.message : String(err),
    });
  });
}

ctx.onmessage = (ev: MessageEvent<HashIn>) => {
  const msg = ev.data;

  switch (msg.t) {
    case "open": {
      // 重传场景下同一 fileId 会重新 open,必须彻底重置状态
      files.delete(msg.fileId);
      ensure(msg.fileId);
      break;
    }

    case "chunk": {
      const st = ensure(msg.fileId);
      const bytes = new Uint8Array(msg.buf);
      const fileId = msg.fileId;
      const index = msg.chunkIndex;
      enqueue(st, fileId, async () => {
        const ready = st.window.push(index, bytes);
        if (st.window.degraded) {
          if (!st.degradedNotified) {
            st.degradedNotified = true;
            post({ t: "degraded", fileId });
          }
          return;
        }
        if (ready.length === 0) return;
        const hasher = await st.hasher;
        for (const part of ready) hasher.update(part);
      });
      break;
    }

    case "finish": {
      const st = ensure(msg.fileId);
      const { fileId, expected } = msg;
      enqueue(st, fileId, async () => {
        if (st.window.degraded) {
          post({ t: "need_reread", fileId });
          return;
        }
        const hasher = await st.hasher;
        const actual = hasher.digest("hex");
        files.delete(fileId);
        post({ t: "result", fileId, ok: actual === expected, actual });
      });
      break;
    }

    case "verify_blob": {
      const { fileId, expected, blob } = msg;
      files.delete(fileId);
      void verifyBlob(fileId, expected, blob);
      break;
    }

    case "close": {
      files.delete(msg.fileId);
      break;
    }
  }
};

/** 降级路径:把落盘后的文件流式读一遍重算 BLAKE3(内存恒定) */
async function verifyBlob(
  fileId: number,
  expected: string,
  blob: Blob,
): Promise<void> {
  try {
    const hasher = await freshHasher();
    const reader = blob.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) hasher.update(value);
    }
    const actual = hasher.digest("hex");
    post({ t: "result", fileId, ok: actual === expected, actual });
  } catch (err) {
    post({
      t: "error",
      fileId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
