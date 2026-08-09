/** 轻量类型安全事件发射器。无外部依赖,可单测。 */
export class Emitter<E> {
  #map = new Map<keyof E, Set<(p: never) => void>>();

  on<K extends keyof E>(key: K, fn: (p: E[K]) => void): () => void {
    let set = this.#map.get(key);
    if (!set) {
      set = new Set();
      this.#map.set(key, set);
    }
    // (p: E[K]) => void 可安全赋给 (p: never) => void(never 是任何类型的子类型)
    const handler: (p: never) => void = fn;
    set.add(handler);
    return () => {
      this.#map.get(key)?.delete(handler);
    };
  }

  emit<K extends keyof E>(key: K, payload: E[K]): void {
    const set = this.#map.get(key);
    if (!set) return;
    // 复制一份再遍历,避免回调内部取消订阅导致迭代器失效
    for (const fn of [...set]) {
      try {
        (fn as unknown as (p: E[K]) => void)(payload);
      } catch (err) {
        console.error("[dropwave] 事件回调抛出异常:", key, err);
      }
    }
  }

  /** 监听器数量,仅用于测试与泄漏排查 */
  count(key: keyof E): number {
    return this.#map.get(key)?.size ?? 0;
  }

  clear(): void {
    this.#map.clear();
  }
}
