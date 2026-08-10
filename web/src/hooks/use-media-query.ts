import { useSyncExternalStore } from "react";

/**
 * 响应式断点判断,跟随 CSS media query 实时更新。
 *
 * 用法:const isMobile = useMediaQuery("(max-width: 640px)");
 * 断点值与 Tailwind 的 sm(640px) 对齐,和布局里的 sm: 前缀保持一致。
 */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window === "undefined") return () => undefined;
      const mql = window.matchMedia(query);
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    },
    () => {
      if (typeof window === "undefined") return false;
      return window.matchMedia(query).matches;
    },
    // SSR/首帧:按非移动端处理,挂载后立刻校正,避免闪烁
    () => false,
  );
}
