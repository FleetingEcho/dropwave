import { useEffect, useRef } from "react";
import {
  CircleCheck,
  CircleX,
  FileText,
  Files,
  Loader2,
  X,
} from "lucide-react";
import { progressBus, type ProgressSnapshot } from "@/lib/progress-bus";
import {
  formatBytes,
  formatEta,
  formatPercent,
  formatSpeed,
  truncateMiddle,
} from "@/lib/format";
import { cn } from "@/lib/utils";
import type { TransferEntry } from "@/store/ui-store";

/**
 * 一条传输。
 *
 * 进度、速率、剩余时间全部由 progressBus 直接写进 DOM:
 * 进度条走 CSS 变量 --p,文字走 textContent。整个传输过程中
 * 这个组件一次都不会 re-render。
 */
function useLiveProgress(
  batchId: string,
  total: number,
  status: TransferEntry["status"],
): {
  barRef: React.RefObject<HTMLDivElement | null>;
  percentRef: React.RefObject<HTMLSpanElement | null>;
  speedRef: React.RefObject<HTMLSpanElement | null>;
  etaRef: React.RefObject<HTMLSpanElement | null>;
} {
  const barRef = useRef<HTMLDivElement>(null);
  const percentRef = useRef<HTMLSpanElement>(null);
  const speedRef = useRef<HTMLSpanElement>(null);
  const etaRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const apply = (snap: ProgressSnapshot): void => {
      const denominator = snap.total || total;
      const ratio = denominator > 0 ? snap.sent / denominator : 0;
      barRef.current?.style.setProperty("--p", String(Math.min(1, ratio)));
      if (percentRef.current) {
        percentRef.current.textContent = formatPercent(ratio);
      }
      if (speedRef.current) {
        speedRef.current.textContent =
          snap.bps > 0 ? formatSpeed(snap.bps) : "—";
      }
      if (etaRef.current) {
        etaRef.current.textContent = formatEta(
          denominator - snap.sent,
          snap.bps,
        );
      }
    };

    if (status === "done") {
      apply({ sent: total, total, bps: 0, at: 0 });
      return;
    }
    return progressBus.subscribe(batchId, apply);
  }, [batchId, total, status]);

  return { barRef, percentRef, speedRef, etaRef };
}

const STATUS_ICON = {
  pending: Loader2,
  active: Loader2,
  done: CircleCheck,
  failed: CircleX,
} as const;

export function TransferRow({
  entry,
  onCancel,
  onDismiss,
}: {
  entry: TransferEntry;
  /** 中断进行中的批次 */
  onCancel?: (batchId: string) => void;
  /** 把已结束(成功或失败)的条目从列表里抹掉 */
  onDismiss?: (batchId: string) => void;
}) {
  const { barRef, percentRef, speedRef, etaRef } = useLiveProgress(
    entry.batchId,
    entry.total,
    entry.status,
  );

  const single = entry.files.length === 1 ? entry.files[0] : null;
  const Icon = STATUS_ICON[entry.status];
  const running = entry.status === "active" || entry.status === "pending";

  return (
    <article
      className={cn(
        "relative rounded-xl bg-surface-1/60 px-3 py-3 pl-4",
        running && "row-active",
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className={cn(
            "mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-surface-2 text-fg-muted",
            entry.status === "done" && "text-neon",
            entry.status === "failed" && "text-destructive",
          )}
        >
          {single ? (
            <FileText className="size-4" />
          ) : (
            <Files className="size-4" />
          )}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <p className="min-w-0 flex-1 truncate text-sm font-medium">
              {single
                ? truncateMiddle(single.name, 42)
                : `${entry.files.length} 个文件`}
            </p>
            <span className="num shrink-0 text-xs text-faint">
              {formatBytes(entry.total)}
            </span>
          </div>

          <div className="mt-2 flex items-center gap-2">
            <div
              ref={barRef}
              className="pbar flex-1"
              data-state={entry.status}
              role="progressbar"
              aria-label={single ? single.name : `${entry.files.length} 个文件`}
            >
              <i className="pbar-fill" />
            </div>
            <span
              ref={percentRef}
              className="num w-11 shrink-0 text-right text-xs text-fg-muted"
            >
              0%
            </span>
          </div>

          <div className="mt-1.5 flex items-center gap-3 text-xs text-faint">
            <Icon
              className={cn(
                "size-3.5 shrink-0",
                running && "animate-spin text-neon",
              )}
              aria-hidden
            />
            {entry.status === "failed" ? (
              <span className="text-destructive">
                {entry.reason ?? "传输中断"}
              </span>
            ) : entry.status === "done" ? (
              <span>已完成</span>
            ) : (
              <>
                <span ref={speedRef} className="num text-neon">
                  —
                </span>
                <span className="text-line">·</span>
                <span>
                  剩 <span ref={etaRef} className="num">--</span>
                </span>
              </>
            )}

            {/* 进行中 → 中断;已结束 → 从列表移除。两者互斥,位置一致。 */}
            {running
              ? onCancel && (
                  <button
                    type="button"
                    onClick={() => onCancel(entry.batchId)}
                    className="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-faint transition-colors hover:bg-surface-2 hover:text-fg"
                  >
                    <X className="size-3" />
                    取消
                  </button>
                )
              : onDismiss && (
                  <button
                    type="button"
                    onClick={() => onDismiss(entry.batchId)}
                    aria-label="从列表移除"
                    title="从列表移除"
                    className="ml-auto inline-flex size-6 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-surface-2 hover:text-fg"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
          </div>
        </div>
      </div>
    </article>
  );
}
