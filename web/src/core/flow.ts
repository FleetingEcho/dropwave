/**
 * 流控相关的纯状态机:背压控制器、速率计、进度节流器。
 * 全部不依赖浏览器 API(时间由调用方注入),便于单测。
 */

import { HIGH_WATER_MARK, LOW_WATER_MARK, PROGRESS_HZ } from "./types";

// ─────────────────────────── 背压状态机 ───────────────────────────

/**
 * 多通道背压状态机(PROTOCOL.md §4.4)。
 *
 * 规则:
 *  - 每写完一帧,把该通道的 `bufferedAmount` 报进来;
 *    超过 HIGH_WATER_MARK 则把该通道标记为「阻塞」。
 *  - 只要有**任意一条**通道阻塞,就暂停 reader worker 读取。
 *    (因为分片按 `chunkIndex % 4` 静态分配,读取继续下去必然会撞上那条通道。)
 *  - 通道的 `onbufferedamountlow`(阈值 = LOW_WATER_MARK)触发时解除标记;
 *    全部通道都不阻塞时恢复读取。
 *
 * 状态机本身不碰 DataChannel,只输出 pause/resume 两个边沿信号。
 */
export class BackpressureController {
  #blocked = new Set<number>();
  #paused = false;
  readonly #high: number;
  readonly #low: number;

  constructor(
    private readonly onPause: () => void,
    private readonly onResume: () => void,
    high: number = HIGH_WATER_MARK,
    low: number = LOW_WATER_MARK,
  ) {
    this.#high = high;
    this.#low = low;
  }

  get paused(): boolean {
    return this.#paused;
  }
  get lowThreshold(): number {
    return this.#low;
  }
  get blockedChannels(): number[] {
    return [...this.#blocked].sort((a, b) => a - b);
  }

  /** 一帧写出后调用。返回当前是否处于暂停态。 */
  afterSend(channelIndex: number, bufferedAmount: number): boolean {
    if (bufferedAmount > this.#high) {
      this.#blocked.add(channelIndex);
      this.#sync();
    }
    return this.#paused;
  }

  /** 对应 `onbufferedamountlow` 事件 */
  onLow(channelIndex: number): boolean {
    if (this.#blocked.delete(channelIndex)) this.#sync();
    return this.#paused;
  }

  /** 通道关闭 / 出错时清掉它的阻塞标记,避免永久卡死 */
  forget(channelIndex: number): void {
    if (this.#blocked.delete(channelIndex)) this.#sync();
  }

  reset(): void {
    this.#blocked.clear();
    this.#sync();
  }

  #sync(): void {
    const shouldPause = this.#blocked.size > 0;
    if (shouldPause === this.#paused) return;
    this.#paused = shouldPause;
    if (shouldPause) this.onPause();
    else this.onResume();
  }
}

// ─────────────────────────── 速率计 ───────────────────────────

/** 滑动窗口速率计,默认窗口 3 秒 */
export class RateMeter {
  #samples: { at: number; bytes: number }[] = [];
  #windowMs: number;

  constructor(windowMs = 3000) {
    this.#windowMs = windowMs;
  }

  add(bytes: number, now: number): void {
    this.#samples.push({ at: now, bytes });
    this.#trim(now);
  }

  /**
   * 返回 bit/s。
   *
   * ⚠️ 只累加**第二个样本起**的字节:第一个样本的字节是在 `first.at` 那一刻
   * 就已经到达的,不属于 `(first.at, now]` 这段区间。把它算进去会让速率系统性
   * 偏高 —— 样本少时(刚开始传、或低速链路)偏差尤其大。
   */
  bps(now: number): number {
    this.#trim(now);
    const first = this.#samples[0];
    if (!first || this.#samples.length < 2) return 0;
    const span = now - first.at;
    if (span <= 0) return 0;
    let total = 0;
    for (let i = 1; i < this.#samples.length; i++) {
      total += this.#samples[i]?.bytes ?? 0;
    }
    return (total * 8 * 1000) / span;
  }

  reset(): void {
    this.#samples = [];
  }

  #trim(now: number): void {
    const cutoff = now - this.#windowMs;
    let drop = 0;
    while (drop < this.#samples.length) {
      const s = this.#samples[drop];
      if (!s || s.at >= cutoff) break;
      drop += 1;
    }
    if (drop > 0) this.#samples.splice(0, drop);
  }
}

// ─────────────────────────── 进度节流 ───────────────────────────

/** 把高频进度更新压到 PROGRESS_HZ(默认 10Hz) */
export class Throttle {
  /** -Infinity 保证第一次 tick 一定放行 */
  #last = Number.NEGATIVE_INFINITY;
  readonly #intervalMs: number;

  constructor(hz: number = PROGRESS_HZ) {
    this.#intervalMs = 1000 / hz;
  }

  /** 允许本次发射则返回 true;`force` 用于终态(100%)必达 */
  tick(now: number, force = false): boolean {
    if (!force && now - this.#last < this.#intervalMs) return false;
    this.#last = now;
    return true;
  }
}
