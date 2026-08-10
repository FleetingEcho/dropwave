import { useMemo } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowDownToLine, ArrowUpFromLine, Inbox } from "lucide-react";
import { TransferRow } from "@/components/room/transfer-row";
import { useReducedMotion } from "@/hooks/use-reduced-motion";
import { cn } from "@/lib/utils";
import type { TransferEntry } from "@/store/ui-store";

function Group({
  title,
  icon: Icon,
  entries,
  onCancel,
  onDismiss,
  reduced,
}: {
  title: string;
  icon: typeof ArrowUpFromLine;
  entries: TransferEntry[];
  onCancel: (batchId: string) => void;
  onDismiss: (batchId: string) => void;
  reduced: boolean;
}) {
  if (entries.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 px-1">
        <Icon className="size-3.5 text-faint" aria-hidden />
        <span className="eyebrow">{title}</span>
        <span className="num text-xs text-faint">{entries.length}</span>
      </div>
      <AnimatePresence initial={false}>
        {entries.map((entry) => (
          <motion.div
            key={entry.batchId}
            layout={!reduced}
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98 }}
            transition={{ duration: reduced ? 0 : 0.24 }}
          >
            <TransferRow
              entry={entry}
              onCancel={onCancel}
              onDismiss={onDismiss}
            />
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

export function TransferList({
  transfers,
  onCancel,
  onDismiss,
  onClearFinished,
  className,
}: {
  transfers: TransferEntry[];
  onCancel: (batchId: string) => void;
  onDismiss: (batchId: string) => void;
  onClearFinished: () => void;
  className?: string;
}) {
  const reduced = useReducedMotion();
  const { sending, receiving, finished } = useMemo(() => {
    const active = transfers.filter(
      (t) => t.status === "pending" || t.status === "active",
    );
    return {
      sending: active.filter((t) => t.direction === "send"),
      receiving: active.filter((t) => t.direction === "recv"),
      finished: transfers.filter(
        (t) => t.status === "done" || t.status === "failed",
      ),
    };
  }, [transfers]);

  return (
    <section className={cn("glass flex flex-col rounded-2xl p-4", className)}>
      <header className="flex items-center justify-between px-1 pb-3">
        <p className="eyebrow">传输</p>
        {finished.length > 0 && (
          <button
            type="button"
            onClick={onClearFinished}
            className="text-xs text-faint underline-offset-4 hover:text-fg-muted hover:underline"
          >
            清空已结束
          </button>
        )}
      </header>

      {transfers.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
          <Inbox className="size-5 text-faint" aria-hidden />
          <p className="text-sm text-fg-muted">还没有传输</p>
          <p className="text-xs leading-relaxed text-faint">
            拖一个文件进来就开始。收到的文件会问你存到哪个目录。
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <Group
            title="正在发送"
            icon={ArrowUpFromLine}
            entries={sending}
            onCancel={onCancel}
            onDismiss={onDismiss}
            reduced={reduced}
          />
          <Group
            title="正在接收"
            icon={ArrowDownToLine}
            entries={receiving}
            onCancel={onCancel}
            onDismiss={onDismiss}
            reduced={reduced}
          />
          <Group
            title="已结束"
            icon={Inbox}
            entries={finished}
            onCancel={onCancel}
            onDismiss={onDismiss}
            reduced={reduced}
          />
        </div>
      )}
    </section>
  );
}
