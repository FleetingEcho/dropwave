/**
 * 批次队列(PROTOCOL.md §3.3)。
 *
 * ── 为什么需要排队 ──
 * 二进制帧头只有 12 字节、不含 batchId,同一 peer 同一方向并发两个批次时
 * `fileId` 会从 0 重复,帧无法归属。协议因此规定「同一 peer、同一方向,任意
 * 时刻只能有一个活跃批次」,由发送方在本地排队实现。
 *
 * ── 关键约束:只约束「一个 peer 的发送方向」──
 * 本队列的实例粒度是 **每个 peer 一个,且只用于发送方向**。
 *   - 接收方向完全不经过它 —— 所以 A→B 正在传的同时 B→A 照样能传,
 *     双向同时互传不受任何串行化影响;
 *   - peer 之间也各有一份 —— 广播时慢 peer 的队列不会挡住快 peer;
 *   - 文字消息走 ctrl 通道,根本不进队列。
 *
 * 纯状态机,不碰任何 IO,可直接单测。
 */

export interface CancelResult {
  /** 被取消的是否是当前活跃批次(是则调用方需要发 cancel_batch 并销毁会话) */
  wasActive: boolean;
  /** 因这次取消而被提升为活跃的批次 */
  next: string | null;
  /** 该 batchId 是否确实在本队列里 */
  found: boolean;
}

export class BatchQueue {
  #active: string | null = null;
  #waiting: string[] = [];

  get active(): string | null {
    return this.#active;
  }

  get waiting(): readonly string[] {
    return this.#waiting;
  }

  get size(): number {
    return (this.#active === null ? 0 : 1) + this.#waiting.length;
  }

  has(batchId: string): boolean {
    return this.#active === batchId || this.#waiting.includes(batchId);
  }

  /** 0 = 活跃中,≥1 = 排队位次,-1 = 不在队列里 */
  positionOf(batchId: string): number {
    if (this.#active === batchId) return 0;
    const i = this.#waiting.indexOf(batchId);
    return i < 0 ? -1 : i + 1;
  }

  /** 入队。返回 true 表示它立刻成为活跃批次,可以马上发 offer_files。 */
  enqueue(batchId: string): boolean {
    if (this.has(batchId)) return this.#active === batchId;
    if (this.#active === null) {
      this.#active = batchId;
      return true;
    }
    this.#waiting.push(batchId);
    return false;
  }

  /**
   * 当前批次结束(batch_complete / 失败)。返回被提升为活跃的下一个批次。
   * 传入的 batchId 不是当前活跃批次时不做任何事(防御性:迟到的回调)。
   */
  finish(batchId: string): string | null {
    if (this.#active !== batchId) return null;
    this.#active = this.#waiting.shift() ?? null;
    return this.#active;
  }

  /** 取消队列中任意位置的批次 */
  cancel(batchId: string): CancelResult {
    if (this.#active === batchId) {
      this.#active = this.#waiting.shift() ?? null;
      return { wasActive: true, next: this.#active, found: true };
    }
    const i = this.#waiting.indexOf(batchId);
    if (i < 0) return { wasActive: false, next: null, found: false };
    this.#waiting.splice(i, 1);
    return { wasActive: false, next: null, found: true };
  }

  clear(): void {
    this.#active = null;
    this.#waiting = [];
  }
}
