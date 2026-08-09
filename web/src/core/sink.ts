/**
 * 落盘抽象。两种实现:
 *  - createFsaSink:File System Access API,流式写盘,支持随机 position 写,
 *    所以分片乱序到达不需要在内存里排队。这是 10GB 级传输的唯一可行路径。
 *  - createBlobSink:内存兜底(Safari / 旧 Firefox),close() 后触发浏览器下载。
 *    受标签页内存限制,实际约 1–2 GB。
 *
 * 两者都实现 types.ts 的 FileSink;另外可选实现 RereadableSink.reread(),
 * 供哈希降级路径「写完回读一遍再校验」使用(见 reorder.ts 的取舍说明)。
 */

import type { FileMeta, FileSink } from "./types";

/** 可回读的 sink。哈希增量窗口降级时用它做全量回读校验。 */
export interface RereadableSink extends FileSink {
  /** 仅在 close() 之后有效;不可回读时返回 null */
  reread(): Promise<Blob | null>;
}

export function isRereadable(sink: FileSink): sink is RereadableSink {
  return typeof (sink as Partial<RereadableSink>).reread === "function";
}

/** 能力探测:是否支持 File System Access 的目录选择 */
export function isFsaSupported(): boolean {
  return (
    typeof globalThis !== "undefined" &&
    "showDirectoryPicker" in globalThis &&
    typeof globalThis.isSecureContext === "boolean" &&
    globalThis.isSecureContext
  );
}

// ─────────────────────────── 文件名去重 ───────────────────────────

/** `a.txt` + 1 → `a (1).txt`;无扩展名的 `README` + 2 → `README (2)` */
export function suffixName(name: string, n: number): string {
  if (n <= 0) return name;
  const dot = name.lastIndexOf(".");
  // 前导点(.gitignore)不算扩展名
  if (dot <= 0) return `${name} (${n})`;
  return `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
}

/**
 * 清洗单个路径段:去掉控制字符和文件系统保留字符。
 * `.` / `..` 会被改写,杜绝对端用相对路径写到所选目录之外。
 */
function safeSegment(seg: string): string {
  const cleaned = seg.replace(/[\x00-\x1f<>:"\\|?*]/g, "_").trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") return "_";
  return cleaned.slice(0, 180);
}

/**
 * 把 `photos/2024/a.jpg` 解析成「叶子目录句柄 + 文件名」,按需创建子目录。
 *
 * 发送方若是整个文件夹拖进来的,`FileMeta.name` 会是 `webkitRelativePath`
 * (含 `/`)。而 `getFileHandle()` 不接受带分隔符的名字 —— 必须逐段下钻,
 * 否则发文件夹会直接抛异常。顺带保留了目录结构,而不是拍平。
 */
async function resolvePath(
  root: FileSystemDirectoryHandle,
  rawName: string,
): Promise<{ dir: FileSystemDirectoryHandle; name: string }> {
  const segments = rawName.split(/[\\/]/).filter((s) => s.length > 0);
  const leaf = segments.pop() ?? "file";
  let dir = root;
  for (const seg of segments) {
    dir = await dir.getDirectoryHandle(safeSegment(seg), { create: true });
  }
  return { dir, name: safeSegment(leaf) };
}

/** 在目录中找一个未被占用的文件名 */
async function pickFreeName(
  dir: FileSystemDirectoryHandle,
  name: string,
): Promise<string> {
  for (let n = 0; n < 1000; n++) {
    const candidate = suffixName(name, n);
    try {
      await dir.getFileHandle(candidate);
      // 能拿到句柄说明已存在,继续试下一个
    } catch {
      return candidate;
    }
  }
  // 极端情况:退化为带时间戳的名字
  return suffixName(name, Date.now() % 100000);
}

// ─────────────────────────── FSA 实现 ───────────────────────────

export async function createFsaSink(
  dirHandle: FileSystemDirectoryHandle,
  meta: FileMeta,
): Promise<RereadableSink> {
  const { dir, name: leafName } = await resolvePath(dirHandle, meta.name);
  const name = await pickFreeName(dir, leafName);
  const fileHandle = await dir.getFileHandle(name, { create: true });
  const writable = await fileHandle.createWritable({ keepExistingData: false });
  let closed = false;

  return {
    async write(chunk: Uint8Array, offset: number): Promise<void> {
      if (closed) throw new Error("sink 已关闭");
      // FSA 支持指定 position 随机写,乱序分片可直接落到正确偏移。
      // 断言 buffer 为 ArrayBuffer:分片一律来自 DataChannel,不可能是
      // SharedArrayBuffer,而 TS 的 `Uint8Array` 默认带 ArrayBufferLike。
      const data = chunk as Uint8Array<ArrayBuffer>;
      await writable.write({ type: "write", position: offset, data });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await writable.close();
    },
    async abort(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await writable.abort();
      } catch {
        /* 忽略 */
      }
      try {
        await dir.removeEntry(name);
      } catch {
        /* 目录可能不允许删除,忽略 */
      }
    },
    async reread(): Promise<Blob | null> {
      if (!closed) return null;
      return await fileHandle.getFile();
    },
  };
}

// ─────────────────────────── 内存兜底实现 ───────────────────────────

export async function createBlobSink(meta: FileMeta): Promise<RereadableSink> {
  // 按 offset 存片段,close() 时排序拼接。乱序到达同样没问题。
  const parts = new Map<number, Uint8Array>();
  let closed = false;
  let blob: Blob | null = null;

  return {
    async write(chunk: Uint8Array, offset: number): Promise<void> {
      if (closed) throw new Error("sink 已关闭");
      // DataChannel 的 buffer 会被复用/回收,必须拷贝一份
      parts.set(offset, new Uint8Array(chunk));
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const offsets = [...parts.keys()].sort((a, b) => a - b);
      const ordered: BlobPart[] = [];
      for (const off of offsets) {
        const part = parts.get(off);
        if (part) ordered.push(part as unknown as BlobPart);
      }
      blob = new Blob(ordered, { type: meta.mime || "application/octet-stream" });
      parts.clear();
      triggerDownload(blob, meta.name);
    },
    async abort(): Promise<void> {
      closed = true;
      parts.clear();
      blob = null;
    },
    async reread(): Promise<Blob | null> {
      return blob;
    },
  };
}

function triggerDownload(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 给浏览器一点时间发起下载再回收
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * 在用户手势里**同步**发起目录选择。返回 null 表示浏览器不支持,调用方走 Blob 降级。
 *
 * ⚠️ 这里绝对不能 await —— 必须同步返回 Promise 以保住手势上下文。
 * 一旦在 await 之后再调 showDirectoryPicker(),浏览器会直接拒绝。
 */
export function requestDirectory(): Promise<FileSystemDirectoryHandle> | null {
  if (!isFsaSupported()) return null;
  const scope = globalThis as typeof globalThis & {
    showDirectoryPicker?: (opts?: {
      id?: string;
      mode?: "read" | "readwrite";
    }) => Promise<FileSystemDirectoryHandle>;
  };
  const picker = scope.showDirectoryPicker;
  if (typeof picker !== "function") return null;
  return picker.call(scope, { id: "dropwave-inbox", mode: "readwrite" });
}

/**
 * 便捷工厂:UI 在用户手势里拿到 dirHandle(或其 Promise)后调用,得到 SinkFactory。
 * 传 null 时降级为内存 Blob。
 *
 * 接受 Promise 是刻意的:`requestDirectory()` 必须同步调用才能保住手势上下文,
 * 此时目录还没选好,只能把 Promise 先交出来惰性 await。
 */
export function makeSinkFactory(
  dirHandle:
    | FileSystemDirectoryHandle
    | Promise<FileSystemDirectoryHandle>
    | null,
): (meta: FileMeta) => Promise<FileSink> {
  return async (meta: FileMeta) => {
    if (!dirHandle) return createBlobSink(meta);
    const handle = await dirHandle;
    return createFsaSink(handle, meta);
  };
}
