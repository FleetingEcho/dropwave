/**
 * 上传模式(中转)HTTP 客户端 —— PROTOCOL.md §8.4 / §8.5。
 *
 * 直连模式下文件走 DataChannel;上传模式下文件走 HTTP 落到服务器磁盘。
 * 这一层只负责「一个文件的上传 / 删除 / 下载链接构造」,
 * 房间状态、模式切换、事件广播全部在 engine.ts 里。
 */

import { withBase } from "./base-path";
import { RateMeter, Throttle } from "./flow";
import { PROGRESS_HZ } from "./types";

/** 上传成功后服务器的回执(§8.5) */
export interface UploadResult {
  id: string;
  name: string;
  size: number;
}

export interface UploadCallbacks {
  /** 已节流到 PROGRESS_HZ;`bps` 是 bit/s,与 batch:progress 口径一致 */
  onProgress?: (sent: number, total: number, bps: number) => void;
  onDone?: (result: UploadResult) => void;
  /** `reason` 是可直接显示给用户的中文原因 */
  onFailed?: (reason: string) => void;
}

/** 一次进行中的上传,唯一能做的事就是中止 */
export interface UploadHandle {
  abort(): void;
}

// ─────────────────────────── URL 构造 ───────────────────────────

/**
 * 从信令 WebSocket 地址推导 HTTP 源。
 * 引擎允许注入自定义 ws 地址(测试 / 反代场景),HTTP 接口必须跟着走同一个源,
 * 否则 token 会发到错误的服务器上。未注入时退回同源。
 */
export function httpOriginFromWs(wsUrl?: string): string {
  if (wsUrl) {
    try {
      const u = new URL(wsUrl);
      u.protocol = u.protocol === "wss:" ? "https:" : "http:";
      return u.origin;
    } catch {
      // 非法 URL 直接落到同源分支
    }
  }
  const loc = globalThis.location as Location | undefined;
  return loc ? loc.origin : "";
}

/** `POST /api/rooms/{code}/files` */
export function uploadUrl(origin: string, roomCode: string): string {
  return `${origin}${withBase("/api/rooms")}/${encodeURIComponent(
    roomCode,
  )}/files`;
}

/**
 * `GET /api/rooms/{code}/files/{id}?token=…`
 *
 * 下载用查询参数带 token,因为 `<a download>` 没法自定义请求头(§8.4)。
 * 房间码、文件 id、token 三段都必须编码 —— token 是服务器生成的随机串,
 * 万一含 `&` / `+` 之类字符,不编码会被 URL 解析截断成错误的凭据。
 */
export function downloadUrl(
  origin: string,
  roomCode: string,
  fileId: string,
  token: string,
): string {
  const path = `${origin}${withBase("/api/rooms")}/${encodeURIComponent(
    roomCode,
  )}/files/${encodeURIComponent(fileId)}`;
  return `${path}?token=${encodeURIComponent(token)}`;
}

// ─────────────────────────── 错误分类 ───────────────────────────

/**
 * 把 HTTP 状态码翻译成可以直接摆到 UI 上的中文原因(§8.5 / §8.6)。
 *
 * `body` 是服务器响应体:413 时它会说明具体超了哪一项配额,能带就带上。
 * `status === 0` 约定表示「请求根本没拿到响应」—— XHR 的 onerror / ontimeout。
 */
export function describeUploadError(status: number, body?: string): string {
  const detail = body?.trim();
  switch (status) {
    case 0:
      return "网络中断,上传失败。请检查网络后重试";
    case 403:
      return "鉴权失败:上传凭据已失效,请刷新页面重新加入房间";
    case 404:
      return "房间不存在或已过期";
    case 409:
      return "房间已不在上传模式,上传已中止";
    case 413:
      return detail
        ? `超出容量限制:${detail}`
        : "超出容量限制:文件太大或房间已满,无法上传";
    case 429:
      return "上传太频繁,请稍后再试";
    default:
      if (status >= 500) {
        return `服务器错误(${status}),上传失败,请稍后重试`;
      }
      return detail
        ? `上传失败(${status}):${detail}`
        : `上传失败(HTTP ${status})`;
  }
}

/** 用户主动取消时的统一文案,与失败原因走同一条展示通道 */
export const UPLOAD_CANCELLED_REASON = "上传已取消";

/** 解析上传成功回执;字段缺失时退回本地已知信息,不让 UI 拿到 undefined */
export function parseUploadResult(
  raw: string,
  fallbackName: string,
  fallbackSize: number,
): UploadResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const id = obj["id"];
  if (typeof id !== "string" || id.length === 0) return null;
  const name = obj["name"];
  const size = obj["size"];
  return {
    id,
    name: typeof name === "string" ? name : fallbackName,
    size: typeof size === "number" ? size : fallbackSize,
  };
}

// ─────────────────────────── 上传 ───────────────────────────

/**
 * 上传一个文件。请求体是裸字节流(直接把 `File` 当 body),不是 multipart(§8.5)。
 *
 * ⚠️ 这里刻意用 XMLHttpRequest 而不是 fetch:
 *    fetch **拿不到上传进度**。`ReadableStream` 请求体(`duplex: "half"`)在
 *    Safari / Firefox 上都还不能用,而且需要 HTTP/2;即便可用,也只能测到
 *    「喂进流的字节」,不等于「已发出去的字节」。`xhr.upload.onprogress` 是
 *    目前唯一在全部目标浏览器上可靠的上传进度来源。取消也一样 ——
 *    `xhr.abort()` 比 AbortController + fetch 的行为更确定。
 *    等 fetch 的 upload streaming 普及后可以换掉,现在不行。
 */
export function uploadFile(
  file: File,
  token: string,
  roomCode: string,
  cb: UploadCallbacks = {},
  origin: string = httpOriginFromWs(),
): UploadHandle {
  const xhr = new XMLHttpRequest();
  const throttle = new Throttle(PROGRESS_HZ);
  const meter = new RateMeter();
  let lastLoaded = 0;
  let aborted = false;
  let settled = false;

  const finishFailed = (reason: string): void => {
    if (settled) return;
    settled = true;
    cb.onFailed?.(reason);
  };

  xhr.open("POST", uploadUrl(origin, roomCode), true);
  // 文件名可能含非 ASCII / 换行,HTTP 头只允许 ASCII,所以 URL 编码后再放头里(§8.5)
  xhr.setRequestHeader("X-Dropwave-Token", token);
  xhr.setRequestHeader("X-Dropwave-Filename", encodeURIComponent(file.name));
  xhr.setRequestHeader(
    "X-Dropwave-Mime",
    file.type || "application/octet-stream",
  );
  xhr.responseType = "text";

  xhr.upload.onprogress = (ev: ProgressEvent) => {
    const total = ev.lengthComputable ? ev.total : file.size;
    const now = Date.now();
    const delta = ev.loaded - lastLoaded;
    lastLoaded = ev.loaded;
    if (delta > 0) meter.add(delta, now);
    // 100% 强制放行:节流窗口不能吞掉终态
    if (!throttle.tick(now, ev.loaded >= total)) return;
    cb.onProgress?.(ev.loaded, total, meter.bps(now));
  };

  xhr.onload = () => {
    if (settled) return;
    const status = xhr.status;
    const body = typeof xhr.response === "string" ? xhr.response : "";
    if (status < 200 || status >= 300) {
      finishFailed(describeUploadError(status, body));
      return;
    }
    const result = parseUploadResult(body, file.name, file.size);
    if (!result) {
      finishFailed("上传完成但服务器回执无法解析,请刷新页面确认");
      return;
    }
    settled = true;
    // 终态进度补一发,保证 UI 停在 100%
    cb.onProgress?.(file.size, file.size, 0);
    cb.onDone?.(result);
  };

  // status 0 = 没拿到响应:断网、跨域被拒、服务器中途掐断
  xhr.onerror = () => finishFailed(describeUploadError(0));
  xhr.ontimeout = () => finishFailed("上传超时,请重试");
  xhr.onabort = () => {
    if (settled) return;
    settled = true;
    if (aborted) cb.onFailed?.(UPLOAD_CANCELLED_REASON);
  };

  xhr.send(file);

  return {
    abort(): void {
      if (settled) return;
      aborted = true;
      xhr.abort();
    },
  };
}

// ─────────────────────────── 删除 ───────────────────────────

/**
 * 删除已上传的文件(§8.5)。只有上传者本人能删,成功后服务器广播
 * `relay_file_removed`,所以这里不需要本地先行移除。
 */
export async function removeRelayFile(
  roomCode: string,
  fileId: string,
  token: string,
  origin: string = httpOriginFromWs(),
): Promise<void> {
  const url = `${origin}${withBase("/api/rooms")}/${encodeURIComponent(
    roomCode,
  )}/files/${encodeURIComponent(fileId)}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "DELETE",
      headers: { "X-Dropwave-Token": token },
    });
  } catch {
    throw new Error("网络中断,删除失败");
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(describeDeleteError(res.status, body));
  }
}

/** 删除的错误语义和上传不同:403 这里是「不是你传的」 */
export function describeDeleteError(status: number, body?: string): string {
  const detail = body?.trim();
  switch (status) {
    case 0:
      return "网络中断,删除失败";
    case 403:
      return "无权删除:只有上传者本人可以删除该文件";
    case 404:
      return "文件已不存在";
    case 409:
      return "房间已不在上传模式,操作已取消";
    default:
      return detail
        ? `删除失败(${status}):${detail}`
        : `删除失败(HTTP ${status})`;
  }
}
