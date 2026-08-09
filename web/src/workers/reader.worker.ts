/**
 * 发送侧 Worker:文件切片 + 组帧 + 增量 BLAKE3。
 *
 * 主线程只把 File 句柄传进来(结构化克隆,不复制内容),Worker 内:
 *  1. 用 file.slice(start, end).arrayBuffer() 按 CHUNK_SIZE 逐片读 —— 绝不一次
 *     性读整个文件,否则 10GB 文件直接 OOM;
 *  2. 同一份切片既喂给 BLAKE3 增量哈希,又组成 12 字节头 + payload 的帧,
 *     哈希不额外读一遍盘;
 *  3. 用 postMessage(buf, [buf]) transferable 零拷贝把帧交回主线程。
 *
 * 背压:主线程根据 DataChannel.bufferedAmount 发 pause / resume,
 * Worker 在读取循环里 await 一个门闩,暂停期间不再读盘也不再产生新 buffer。
 */

import { createBLAKE3 } from "hash-wasm";
import { CHUNK_SIZE, FLAG_LAST_CHUNK } from "../core/types";
import { encodeFrame } from "../core/protocol";

export type ReaderIn =
  | { t: "start"; fileId: number; file: File }
  | { t: "pause" }
  | { t: "resume" }
  | { t: "abort" };

export type ReaderOut =
  | {
      t: "frame";
      fileId: number;
      chunkIndex: number;
      size: number;
      last: boolean;
      buf: ArrayBuffer;
    }
  | { t: "hash"; fileId: number; hash: string }
  | { t: "aborted"; fileId: number }
  | { t: "error"; fileId: number; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let paused = false;
let waiters: (() => void)[] = [];
/** 每次 start 递增,用于让旧的读取循环自行退出(abort / 重传场景) */
let generation = 0;

function post(msg: ReaderOut, transfer: Transferable[] = []): void {
  ctx.postMessage(msg, transfer);
}

function releaseWaiters(): void {
  const list = waiters;
  waiters = [];
  for (const fn of list) fn();
}

function gate(): Promise<void> {
  return new Promise<void>((resolve) => {
    waiters.push(resolve);
  });
}

ctx.onmessage = (ev: MessageEvent<ReaderIn>) => {
  const msg = ev.data;
  switch (msg.t) {
    case "start":
      generation += 1;
      paused = false;
      releaseWaiters();
      void run(msg.fileId, msg.file, generation);
      break;
    case "pause":
      paused = true;
      break;
    case "resume":
      paused = false;
      releaseWaiters();
      break;
    case "abort":
      generation += 1;
      paused = false;
      releaseWaiters();
      break;
  }
};

async function run(fileId: number, file: File, gen: number): Promise<void> {
  try {
    const hasher = await createBLAKE3();
    hasher.init();
    if (gen !== generation) {
      post({ t: "aborted", fileId });
      return;
    }

    const chunks = Math.ceil(file.size / CHUNK_SIZE);
    for (let i = 0; i < chunks; i++) {
      // 暂停门闩:背压期间彻底停止读盘
      while (paused && gen === generation) await gate();
      if (gen !== generation) {
        post({ t: "aborted", fileId });
        return;
      }

      const start = i * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const ab = await file.slice(start, end).arrayBuffer();
      if (gen !== generation) {
        post({ t: "aborted", fileId });
        return;
      }
      const bytes = new Uint8Array(ab);
      hasher.update(bytes);

      const last = i === chunks - 1;
      const frame = encodeFrame(fileId, i, last ? FLAG_LAST_CHUNK : 0, bytes);
      post(
        { t: "frame", fileId, chunkIndex: i, size: bytes.byteLength, last, buf: frame },
        [frame],
      );
    }

    // 空文件(chunks === 0)也要给出哈希,接收侧据此立即完成该文件
    post({ t: "hash", fileId, hash: hasher.digest("hex") });
  } catch (err) {
    post({
      t: "error",
      fileId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
