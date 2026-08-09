import { useState } from "react";
import { Check, Copy, QrCode as QrIcon } from "lucide-react";
import { QrCode } from "@/components/common/qr-code";
import { Button } from "@/components/ui/button";
import { useCopy } from "@/hooks/use-copy";
import { cn } from "@/lib/utils";

/** 加入链接:带上房间码,扫码即入 */
function joinUrl(code: string): string {
  if (typeof window === "undefined") return code;
  return `${window.location.origin}/#${code}`;
}

export function RoomCodePanel({
  code,
  className,
}: {
  code: string;
  className?: string;
}) {
  const [showQr, setShowQr] = useState(false);
  const { copied, copy } = useCopy();
  const url = joinUrl(code);

  return (
    <section className={cn("glass rounded-2xl p-5 sm:p-6", className)}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="eyebrow">房间码</p>
          <button
            type="button"
            onClick={() => void copy(code)}
            title="点击复制房间码"
            className={cn(
              "num group mt-2 flex items-baseline gap-2 rounded-lg text-left",
              "text-[2.75rem] leading-none font-medium tracking-[0.14em] text-neon sm:text-5xl",
              "transition-opacity hover:opacity-80",
            )}
          >
            {code}
            <span className="text-fg-muted transition-colors group-hover:text-neon">
              {copied ? (
                <Check className="size-4" />
              ) : (
                <Copy className="size-4" />
              )}
            </span>
          </button>
          <p className="mt-3 text-[13px] leading-relaxed text-fg-muted">
            {/* 文案不能提「右边」:移动端二维码是收在按钮里的 */}
            {copied ? "已复制。" : "报给对面,或者让 TA 扫二维码。"}
          </p>
        </div>

        <div className="flex flex-col items-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setShowQr((v) => !v)}
            aria-expanded={showQr}
            className="sm:hidden"
          >
            <QrIcon className="size-4" />
            {showQr ? "收起" : "二维码"}
          </Button>
          <div className={cn("hidden sm:block", showQr && "block")}>
            <QrCode value={url} size={132} />
          </div>
        </div>
      </div>
    </section>
  );
}
