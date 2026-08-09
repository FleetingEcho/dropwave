import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * 页面外壳:氛围底 + 顶栏 + 内容。
 *
 * 底色不是纯黑,加两团极低透明度的光晕给暗面一点纵深;
 * 玻璃只留给房间面板和文件卡,这里不用,避免糊成一片。
 */
export function AppShell({
  rail,
  children,
  armed,
}: {
  rail: ReactNode;
  children: ReactNode;
  /** 拖拽悬停时整页进入接管态 */
  armed?: boolean;
}) {
  return (
    <div
      className={cn(
        "relative flex min-h-dvh flex-col transition-shadow duration-200",
        armed && "drop-armed",
      )}
    >
      {/* 氛围层 */}
      <div
        aria-hidden
        className="pointer-events-none fixed inset-0 -z-10 overflow-hidden"
      >
        <div className="absolute -top-40 left-1/2 h-[46rem] w-[46rem] -translate-x-1/2 rounded-full bg-neon/6 blur-[140px]" />
        <div className="absolute -bottom-52 -left-32 h-[34rem] w-[34rem] rounded-full bg-active/5 blur-[140px]" />
        <div
          className="absolute inset-0 opacity-[0.16]"
          style={{
            backgroundImage:
              "linear-gradient(oklch(1 0 0 / 0.035) 1px, transparent 1px), linear-gradient(90deg, oklch(1 0 0 / 0.035) 1px, transparent 1px)",
            backgroundSize: "72px 72px",
            maskImage:
              "radial-gradient(ellipse 80% 60% at 50% 0%, black, transparent 75%)",
          }}
        />
      </div>

      <header className="sticky top-0 z-30 border-b border-line-soft/70 bg-background/70 backdrop-blur-xl">
        <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          {rail}
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6">
        {children}
      </main>
    </div>
  );
}
