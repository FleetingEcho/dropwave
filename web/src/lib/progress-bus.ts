import type { Unsubscribe } from "@/core/types";

/**
 * 进度总线 —— React 之外的可变状态。
 *
 * 引擎的 batch:progress 是 10Hz,若走 zustand 会让整棵传输列表每秒重渲染 10 次。
 * 这里把高频数值单独接出来,组件订阅后直接写 DOM(style / textContent),
 * React 只负责结构变化(条目增删、状态迁移)。
 */

export interface ProgressSnapshot {
  /** 已传字节 */
  sent: number;
  /** 总字节 */
  total: number;
  /** 瞬时速率 B/s */
  bps: number;
  /** 最近一次更新时间戳 */
  at: number;
}

type Listener = (snap: ProgressSnapshot) => void;

const EMPTY: ProgressSnapshot = { sent: 0, total: 0, bps: 0, at: 0 };

/** 认定「已停止」的静默阈值:超过这个时间没有新进度就不计入总速率 */
const STALE_MS = 1500;

class ProgressBus {
  #snapshots = new Map<string, ProgressSnapshot>();
  #listeners = new Map<string, Set<Listener>>();

  publish(batchId: string, snap: Omit<ProgressSnapshot, "at">): void {
    const next: ProgressSnapshot = { ...snap, at: performance.now() };
    this.#snapshots.set(batchId, next);
    const set = this.#listeners.get(batchId);
    if (set) for (const fn of set) fn(next);
  }

  get(batchId: string): ProgressSnapshot {
    return this.#snapshots.get(batchId) ?? EMPTY;
  }

  subscribe(batchId: string, fn: Listener): Unsubscribe {
    let set = this.#listeners.get(batchId);
    if (!set) {
      set = new Set();
      this.#listeners.set(batchId, set);
    }
    set.add(fn);
    const existing = this.#snapshots.get(batchId);
    if (existing) fn(existing);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.#listeners.delete(batchId);
    };
  }

  /** 所有活跃批次的速率之和 —— 驱动主视觉光带 */
  totalBps(): number {
    const now = performance.now();
    let sum = 0;
    for (const snap of this.#snapshots.values()) {
      if (now - snap.at < STALE_MS) sum += snap.bps;
    }
    return sum;
  }

  clear(batchId: string): void {
    this.#snapshots.delete(batchId);
  }

  reset(): void {
    this.#snapshots.clear();
  }
}

export const progressBus = new ProgressBus();
