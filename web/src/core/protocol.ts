/**
 * 二进制帧编解码 + 控制通道消息封装。
 *
 * 帧格式(PROTOCOL.md §4.2),12 字节小端头:
 *   [0,4)  fileId      u32 LE
 *   [4,8)  chunkIndex  u32 LE
 *   [8,12) flags       u32 LE   —— 仅 0x1 = LAST_CHUNK 合法,其余位保留必须为 0
 *   [12,…) payload     ≤ CHUNK_SIZE
 *
 * 本文件是纯逻辑,不依赖任何浏览器 API(除 TextEncoder/JSON),可直接单测。
 */

import {
  FLAG_LAST_CHUNK,
  FRAME_HEADER_SIZE,
  CHUNK_SIZE,
  type CtrlMsg,
} from "./types";

// ─────────────────────────── 二进制帧 ───────────────────────────

export interface FrameHeader {
  fileId: number;
  chunkIndex: number;
  flags: number;
}

export interface Frame extends FrameHeader {
  /** payload 是 **原 buffer 的视图**,不复制。调用方若要长期持有须自行 slice。 */
  payload: Uint8Array;
  /** 是否为该文件的最后一片 */
  last: boolean;
}

/** 除 LAST_CHUNK 外的所有位;命中任何一位都视为非法帧 */
const RESERVED_FLAG_MASK = ~FLAG_LAST_CHUNK >>> 0;

/**
 * 组帧:分配 `12 + payload.length` 的新 ArrayBuffer,写头 + 拷贝载荷。
 * 返回的 buffer 可直接作为 transferable 交给主线程 / DataChannel。
 */
export function encodeFrame(
  fileId: number,
  chunkIndex: number,
  flags: number,
  payload: Uint8Array,
): ArrayBuffer {
  const buf = new ArrayBuffer(FRAME_HEADER_SIZE + payload.byteLength);
  const view = new DataView(buf);
  view.setUint32(0, fileId >>> 0, true);
  view.setUint32(4, chunkIndex >>> 0, true);
  view.setUint32(8, flags >>> 0, true);
  new Uint8Array(buf, FRAME_HEADER_SIZE).set(payload);
  return buf;
}

/**
 * 解帧。非法帧返回 `null`(调用方应丢弃并记警告)。
 * 非法的定义:长度不足 12、payload 超过 CHUNK_SIZE、flags 含保留位。
 */
export function decodeFrame(buf: ArrayBuffer): Frame | null {
  if (buf.byteLength < FRAME_HEADER_SIZE) return null;
  const view = new DataView(buf);
  const fileId = view.getUint32(0, true);
  const chunkIndex = view.getUint32(4, true);
  const flags = view.getUint32(8, true);
  if ((flags & RESERVED_FLAG_MASK) !== 0) return null;
  const payloadLen = buf.byteLength - FRAME_HEADER_SIZE;
  if (payloadLen > CHUNK_SIZE) return null;
  return {
    fileId,
    chunkIndex,
    flags,
    last: (flags & FLAG_LAST_CHUNK) !== 0,
    payload: new Uint8Array(buf, FRAME_HEADER_SIZE, payloadLen),
  };
}

/** 解帧失败时统一的告警入口,便于测试时替换 */
export function warnBadFrame(source: string, byteLength: number): void {
  console.warn(
    `[dropwave] 丢弃非法帧 (来源=${source}, 长度=${byteLength}B):帧头校验未通过`,
  );
}

// ─────────────────────────── 控制通道 ───────────────────────────

/** 所有合法的 CtrlMsg 判别式 */
const CTRL_TAGS = new Set<CtrlMsg["t"]>([
  "offer_files",
  "accept_batch",
  "reject_batch",
  "cancel_batch",
  "file_start",
  "file_complete",
  "file_verified",
  "file_failed",
  "batch_complete",
  "text",
  "ping",
  "pong",
]);

export function encodeCtrl(msg: CtrlMsg): string {
  return JSON.stringify(msg);
}

function isTag(v: unknown): v is CtrlMsg["t"] {
  return typeof v === "string" && CTRL_TAGS.has(v as CtrlMsg["t"]);
}

/**
 * 解析控制消息。结构非法返回 null。
 * 只做判别式与关键字段的浅校验 —— 深校验的收益远低于复杂度成本,
 * 且数据通道内容受 DTLS 保护、来源已经是握手过的 peer。
 */
export function decodeCtrl(raw: string): CtrlMsg | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  if (!isTag(obj["t"])) return null;

  switch (obj["t"]) {
    case "offer_files":
      return typeof obj["batchId"] === "string" && Array.isArray(obj["files"])
        ? (parsed as CtrlMsg)
        : null;
    case "accept_batch":
    case "cancel_batch":
    case "batch_complete":
    case "reject_batch":
      return typeof obj["batchId"] === "string" ? (parsed as CtrlMsg) : null;
    // per-file 消息自 v1 起一律带 batchId(PROTOCOL.md §3.1),缺任一字段即丢弃
    case "file_start":
    case "file_complete":
    case "file_verified":
    case "file_failed":
      return typeof obj["fileId"] === "number" &&
        typeof obj["batchId"] === "string"
        ? (parsed as CtrlMsg)
        : null;
    case "text":
      return typeof obj["id"] === "string" && typeof obj["body"] === "string"
        ? (parsed as CtrlMsg)
        : null;
    case "ping":
    case "pong":
      return parsed as CtrlMsg;
  }
}
