import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  CircleX,
  CloudUpload,
  Download,
  FileText,
  Loader2,
  Trash2,
  X,
} from "lucide-react";
import type { PeerId, RelayFile } from "@/core/types";
import { uploadProgressKey } from "@/hooks/use-engine-bridge";
import { useReducedMotion } from "@/hooks/use-reduced-motion";
import {
  formatBytes,
  formatEta,
  formatPercent,
  formatSpeed,
  truncateMiddle,
} from "@/lib/format";
import { progressBus, type ProgressSnapshot } from "@/lib/progress-bus";
import { cn } from "@/lib/utils";
import type { UploadEntry } from "@/store/ui-store";

/**
 * 上传模式的文件面板:上面是本机正在上传的,下面是服务器上已有的。
 *
 * 上传进度和传输列表用同一套办法 —— 数值由 progressBus 直接写进 DOM,
 * 组件在整个上传过程中一次都不 re-render。
 */

function timeOf(at: number): string {
  return new Date(at).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function UploadRow({
  entry,
  onCancel,
  onDismiss,
}: {
  entry: UploadEntry;
  onCancel: (uploadId: string) => void;
  onDismiss: (uploadId: string) => void;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const percentRef = useRef<HTMLSpanElement>(null);
  const speedRef = useRef<HTMLSpanElement>(null);
  const etaRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (entry.status === "failed") return;
    const apply = (snap: ProgressSnapshot): void => {
      const denominator = snap.total || entry.size;
      const ratio = denominator > 0 ? snap.sent / denominator : 0;
      barRef.current?.style.setProperty("--p", String(Math.min(1, ratio)));
      if (percentRef.current) percentRef.current.textContent = formatPercent(ratio);
      if (speedRef.current) {
        speedRef.current.textContent = snap.bps > 0 ? formatSpeed(snap.bps) : "—";
      }
      if (etaRef.current) {
        etaRef.current.textContent = formatEta(denominator - snap.sent, snap.bps);
      }
    };
    return progressBus.subscribe(uploadProgressKey(entry.uploadId), apply);
  }, [entry.uploadId, entry.size, entry.status]);

  const failed = entry.status === "failed";

  return (
    <article
      className={cn(
        "relative rounded-xl bg-surface-1/60 px-3 py-3 pl-4",
        !failed && "row-uploading",
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className={cn(
            "mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-surface-2",
            failed ? "text-destructive" : "text-active",
          )}
        >
          {failed ? (
            <CircleX className="size-4" />
          ) : (
            <CloudUpload className="size-4" />
          )}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <p className="min-w-0 flex-1 truncate text-sm font-medium">
              {truncateMiddle(entry.name, 42)}
            </p>
            <span className="num shrink-0 text-xs text-faint">
              {formatBytes(entry.size)}
            </span>
          </div>

          {!failed && (
            <div className="mt-2 flex items-center gap-2">
              <div
                ref={barRef}
                className="pbar flex-1"
                data-tone="relay"
                role="progressbar"
                aria-label={`上传 ${entry.name}`}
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
          )}

          <div className="mt-1.5 flex items-center gap-3 text-xs text-faint">
            {failed ? (
              <>
                <CircleX className="size-3.5 shrink-0 text-destructive" aria-hidden />
                {/* 引擎给的中文原因,原样显示 */}
                <span className="min-w-0 flex-1 text-destructive">
                  {entry.reason ?? "上传失败"}
                </span>
                <button
                  type="button"
                  onClick={() => onDismiss(entry.uploadId)}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-faint transition-colors hover:bg-surface-2 hover:text-fg"
                >
                  <X className="size-3" />
                  收起
                </button>
              </>
            ) : entry.status === "finishing" ? (
              <>
                <Loader2 className="size-3.5 shrink-0 animate-spin text-active" aria-hidden />
                <span>已传完,等服务器落盘</span>
              </>
            ) : (
              <>
                <Loader2 className="size-3.5 shrink-0 animate-spin text-active" aria-hidden />
                <span ref={speedRef} className="num text-active">
                  —
                </span>
                <span className="text-line">·</span>
                <span>
                  剩 <span ref={etaRef} className="num">--</span>
                </span>
                <button
                  type="button"
                  onClick={() => onCancel(entry.uploadId)}
                  className="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-faint transition-colors hover:bg-surface-2 hover:text-fg"
                >
                  <X className="size-3" />
                  取消
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

function FileRow({
  file,
  uploaderName,
  mine,
  href,
  onRemove,
}: {
  file: RelayFile;
  uploaderName: string;
  mine: boolean;
  href: string;
  onRemove: (id: string) => void;
}) {
  return (
    <article className="flex items-center gap-3 rounded-xl bg-surface-1/60 px-3 py-2.5">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface-2 text-fg-muted">
        <FileText className="size-4" aria-hidden />
      </span>

      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">
          {truncateMiddle(file.name, 38)}
        </p>
        <p className="mt-0.5 flex items-center gap-1.5 text-xs text-faint">
          <span className="num">{formatBytes(file.size)}</span>
          <span className="text-line">·</span>
          <span className="truncate">{mine ? "本机上传" : uploaderName}</span>
          <span className="text-line">·</span>
          <span className="num">{timeOf(file.at)}</span>
        </p>
      </div>

      <a
        href={href}
        download={file.name}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-surface-2 px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-3"
      >
        <Download className="size-3.5" aria-hidden />
        下载
      </a>

      {mine && (
        <button
          type="button"
          onClick={() => onRemove(file.id)}
          title="从服务器上删掉"
          aria-label={`删除 ${file.name}`}
          className="grid size-8 shrink-0 place-items-center rounded-md text-faint transition-colors hover:bg-destructive/15 hover:text-destructive"
        >
          <Trash2 className="size-3.5" aria-hidden />
        </button>
      )}
    </article>
  );
}

export function RelayFileList({
  files,
  uploads,
  selfId,
  nameOf,
  downloadUrl,
  onCancelUpload,
  onDismissUpload,
  onRemoveFile,
  className,
}: {
  files: RelayFile[];
  uploads: UploadEntry[];
  selfId: PeerId | null;
  nameOf: (id: PeerId) => string;
  downloadUrl: (id: string) => string;
  onCancelUpload: (uploadId: string) => void;
  onDismissUpload: (uploadId: string) => void;
  onRemoveFile: (id: string) => void;
  className?: string;
}) {
  const reduced = useReducedMotion();
  const empty = files.length === 0 && uploads.length === 0;

  return (
    <section className={cn("glass flex flex-col rounded-2xl p-4", className)}>
      <header className="flex items-baseline justify-between gap-3 px-1 pb-3">
        <p className="eyebrow">服务器上的文件</p>
        <span className="num text-xs text-faint">{files.length}</span>
      </header>

      {empty ? (
        <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
          <CloudUpload className="size-5 text-faint" aria-hidden />
          <p className="text-sm text-fg-muted">服务器上还没有文件</p>
          <p className="text-xs leading-relaxed text-faint">
            上传之后,房间里所有设备都能下载。房间一关就删掉。
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <AnimatePresence initial={false}>
            {uploads.map((entry) => (
              <motion.div
                key={entry.uploadId}
                layout={!reduced}
                initial={{ opacity: 0, y: -8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.98 }}
                transition={{ duration: reduced ? 0 : 0.24 }}
              >
                <UploadRow
                  entry={entry}
                  onCancel={onCancelUpload}
                  onDismiss={onDismissUpload}
                />
              </motion.div>
            ))}
            {files.map((file) => (
              <motion.div
                key={file.id}
                layout={!reduced}
                initial={{ opacity: 0, y: -8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.98 }}
                transition={{ duration: reduced ? 0 : 0.24 }}
              >
                <FileRow
                  file={file}
                  uploaderName={nameOf(file.from)}
                  mine={file.from === selfId}
                  href={downloadUrl(file.id)}
                  onRemove={onRemoveFile}
                />
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      )}

      {/* 这句是承诺,必须常驻,不能只在切模式时闪一下 */}
      <p className="mt-3 flex items-center gap-1.5 px-1 text-xs leading-relaxed text-faint">
        <Trash2 className="size-3 shrink-0" aria-hidden />
        房间关闭后,这些文件会从服务器上自动删除。
      </p>
    </section>
  );
}
