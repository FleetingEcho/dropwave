import { cn } from "@/lib/utils";

/** 品牌标记:一段被压缩又释放的波形,对应「投放 → 传播」 */
export function WaveMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 28 16"
      className={cn("h-4 w-7", className)}
      fill="none"
      aria-hidden
    >
      <path
        d="M1 8h3.2l2.1-5.4L9.6 13l2.6-8.2L14.9 11l2-3h9.1"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <div className={cn("flex items-center gap-2 text-neon", className)}>
      <WaveMark />
      <span className="num text-[13px] font-semibold tracking-[0.28em] text-fg">
        DROPWAVE
      </span>
    </div>
  );
}
