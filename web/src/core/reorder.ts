/**
 * 乱序重组滑动窗口。
 *
 * ── 为什么需要它 ──
 * 接收侧同时监听 4 条 DataChannel,虽然每条通道内部 ordered,但通道之间没有
 * 任何顺序保证,所以分片会**乱序到达**。落盘不受影响(FSA 支持按 position
 * 随机写),但 BLAKE3 是流式哈希,`update()` 必须严格按字节顺序喂入。
 *
 * ── 取舍(重要)──
 * 本窗口缓存「已到达但前面还有空洞」的分片,只在连续前缀就绪时才把它们按序
 * 交出去喂给 hasher。这带来一个内存风险:如果某条通道被慢速链路拖住,而其他
 * 三条跑得飞快,空洞前面的缓存会无限增长。
 *
 * 因此设了 `maxBytes`(默认 32 MiB)上限。**超限后窗口进入 degraded 状态**:
 *   - 立即丢弃全部缓存,不再累积内存;
 *   - 后续分片一律丢弃,不再尝试增量哈希;
 *   - 调用方(hash.worker)据此降级为「文件写盘 close() 之后,把文件整体回读
 *     一遍再算哈希」。
 *
 * 降级路径慢(多一次全量读盘),但内存恒定且结果依然正确。反过来,如果不设
 * 上限,传 10 GB 文件遇到一条慢通道就会 OOM —— 这正是我们要避免的失败模式。
 * 选择「内存有界 + 偶尔慢一次」而不是「快但可能崩」。
 *
 * 注:32 MiB = 512 个 64 KiB 分片,正常网络下通道间的进度差远小于这个数,
 * 降级路径实际上极少触发。
 */

export const DEFAULT_WINDOW_BYTES = 32 * 1024 * 1024;

export class ReorderWindow {
  /** 下一个期望的 chunkIndex(连续前缀的末端) */
  #next = 0;
  #pending = new Map<number, Uint8Array>();
  #pendingBytes = 0;
  #degraded = false;
  readonly #maxBytes: number;

  constructor(maxBytes: number = DEFAULT_WINDOW_BYTES) {
    this.#maxBytes = maxBytes;
  }

  get next(): number {
    return this.#next;
  }
  get degraded(): boolean {
    return this.#degraded;
  }
  get pendingBytes(): number {
    return this.#pendingBytes;
  }
  get pendingCount(): number {
    return this.#pending.size;
  }

  /**
   * 压入一个分片,返回「此刻可以按序喂给 hasher 的分片列表」(可能为空)。
   * 已降级时永远返回空数组,并丢弃数据。
   */
  push(index: number, data: Uint8Array): Uint8Array[] {
    if (this.#degraded) return [];
    // 重复 / 迟到的旧分片:直接丢弃(可靠通道下不应发生,防御性处理)
    if (index < this.#next) return [];

    if (index > this.#next) {
      if (!this.#pending.has(index)) {
        this.#pending.set(index, data);
        this.#pendingBytes += data.byteLength;
        if (this.#pendingBytes > this.#maxBytes) this.#degrade();
      }
      return [];
    }

    // index === next:连续前缀延伸,顺带把缓存里能接上的一并交出
    const out: Uint8Array[] = [data];
    this.#next += 1;
    for (;;) {
      const hit = this.#pending.get(this.#next);
      if (!hit) break;
      this.#pending.delete(this.#next);
      this.#pendingBytes -= hit.byteLength;
      out.push(hit);
      this.#next += 1;
    }
    return out;
  }

  #degrade(): void {
    this.#degraded = true;
    this.#pending.clear();
    this.#pendingBytes = 0;
  }

  reset(): void {
    this.#next = 0;
    this.#pending.clear();
    this.#pendingBytes = 0;
    this.#degraded = false;
  }
}
