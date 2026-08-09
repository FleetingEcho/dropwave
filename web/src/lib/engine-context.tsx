import { createContext, useContext, useEffect, useMemo } from "react";
import type { ReactNode } from "react";
import type { Engine } from "@/core/types";
import { createEngine as createRealEngine } from "@/core";
import { MockEngine } from "@/lib/mock-engine";

/**
 * 引擎注入点。
 *
 * 默认使用真引擎(web/src/core)。带 `?mock=1` 时切到假引擎,
 * 用于没有信令服务器时单独预览界面 —— 界面层两种情况下代码完全一致。
 */

interface EngineContextValue {
  engine: Engine;
  /** 当前跑的是假引擎(界面预览用),UI 会据此启用演示数据 */
  isMock: boolean;
}

const EngineContext = createContext<EngineContextValue | null>(null);

function wantsMock(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get("mock") === "1";
}

function createEngine(): EngineContextValue {
  return wantsMock()
    ? { engine: new MockEngine(), isMock: true }
    : { engine: createRealEngine(), isMock: false };
}

export function EngineProvider({ children }: { children: ReactNode }) {
  const value = useMemo(createEngine, []);

  useEffect(() => {
    return () => value.engine.destroy();
  }, [value]);

  return (
    <EngineContext.Provider value={value}>{children}</EngineContext.Provider>
  );
}

export function useEngine(): Engine {
  const ctx = useContext(EngineContext);
  if (!ctx) throw new Error("useEngine 必须在 <EngineProvider> 内使用");
  return ctx.engine;
}

export function useIsMockEngine(): boolean {
  const ctx = useContext(EngineContext);
  return ctx?.isMock ?? false;
}
