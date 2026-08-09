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

// 全部共享类型与常量(来自冻结的 types.ts)
export * from "./types";
