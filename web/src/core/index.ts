/**
 * DropWave 传输引擎公开入口。UI 层只 import 这里。
 */

export { createEngine } from "./engine";

// 落盘能力(UI 需在用户手势内拿 dirHandle,再构造 SinkFactory)
export {
  isFsaSupported,
  requestDirectory,
  createFsaSink,
  createBlobSink,
  makeSinkFactory,
} from "./sink";

// 上传模式(PROTOCOL.md §8)。引擎内部已封装,这里额外导出给需要
// 自行拼下载链接 / 复用错误文案的调用方。
export {
  describeDeleteError,
  describeUploadError,
  downloadUrl,
  httpOriginFromWs,
  UPLOAD_CANCELLED_REASON,
} from "./relay";
export type { UploadCallbacks, UploadHandle, UploadResult } from "./relay";

// 全部共享类型与常量(来自冻结的 types.ts)
export * from "./types";
