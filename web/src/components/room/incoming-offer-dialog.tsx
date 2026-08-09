import { AlertTriangle, Download, FolderDown } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { isFsaSupported } from "@/core";
import { formatBytes, truncateMiddle } from "@/lib/format";
import type { IncomingOffer } from "@/store/ui-store";

/**
 * 接收确认。
 *
 * ⚠️ 「接收」按钮的 onClick 是整条链路上唯一的用户手势。
 *    onAccept 内部必须**同步**发起 showDirectoryPicker(),
 *    所以这里绝不能在调用前插入任何 await / setTimeout。
 */
export function IncomingOfferDialog({
  offer,
  senderName,
  onAccept,
  onReject,
}: {
  offer: IncomingOffer | null;
  senderName: string;
  onAccept: (offer: IncomingOffer) => void;
  onReject: (offer: IncomingOffer) => void;
}) {
  const open = offer !== null;
  const total = offer?.files.reduce((sum, f) => sum + f.size, 0) ?? 0;
  const streaming = isFsaSupported();
  const oversized = !streaming && total > 1024 ** 3;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && offer) onReject(offer);
      }}
    >
      <DialogContent className="glass max-w-md gap-0 p-0" showCloseButton={false}>
        <DialogHeader className="gap-1.5 p-5 pb-4 text-left">
          <p className="eyebrow">收到文件</p>
          <DialogTitle className="text-xl font-medium">
            {senderName} 要发 {offer?.files.length ?? 0} 个文件
          </DialogTitle>
          <DialogDescription className="text-fg-muted">
            合计{" "}
            <span className="num text-fg">{formatBytes(total)}</span>
            。接收前会让你选一个保存目录,之后全部文件直接写进去。
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-56 border-y border-line-soft">
          <ul className="divide-y divide-line-soft/60">
            {offer?.files.map((file) => (
              <li
                key={file.id}
                className="flex items-center gap-3 px-5 py-2.5 text-sm"
              >
                <span className="min-w-0 flex-1 truncate">
                  {truncateMiddle(file.name, 34)}
                </span>
                <span className="num shrink-0 text-xs text-faint">
                  {formatBytes(file.size)}
                </span>
              </li>
            ))}
          </ul>
        </ScrollArea>

        {!streaming && (
          <div className="flex gap-2.5 px-5 py-3 text-[13px] leading-relaxed text-fg-muted">
            <AlertTriangle
              className="mt-0.5 size-4 shrink-0 text-relay"
              aria-hidden
            />
            <p>
              这个浏览器不能直接写盘,文件会先收进内存再下载。
              <span className={oversized ? "text-relay" : undefined}>
                建议单次不超过 1GB
              </span>
              ,再大可能会让标签页崩掉。
            </p>
          </div>
        )}

        <div className="flex gap-2 p-5 pt-3">
          <Button
            variant="ghost"
            className="flex-1 text-fg-muted"
            onClick={(e) => {
              e.currentTarget.blur();
              if (offer) onReject(offer);
            }}
          >
            不收
          </Button>
          <Button
            className="flex-[2]"
            // 同步调用栈:点击 → showDirectoryPicker,中间不能有 await。
            // blur() 是同步的、且不消耗用户激活状态,放在前面安全 ——
            // 它避免了对话框卸载时焦点仍留在按钮上、被 aria-hidden 盖住。
            onClick={(e) => {
              e.currentTarget.blur();
              if (offer) onAccept(offer);
            }}
          >
            {streaming ? (
              <FolderDown className="size-4" />
            ) : (
              <Download className="size-4" />
            )}
            {streaming ? "选目录并接收" : "接收"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
