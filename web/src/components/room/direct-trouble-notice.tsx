import { CloudUpload, ShieldOff, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * 直连走不通时的出口。
 *
 * 两种触发:
 *  1. 有 peer 的链路直接 `failed` —— 打洞失败,已成事实
 *  2. 页面不在安全上下文(非 HTTPS / 非 localhost)—— WebRTC 根本用不了,
 *     这个要在用户白等之前就说
 *
 * 只在直连模式下出现,永远带一键切换。
 */
export function DirectTroubleNotice({
  kind,
  peerNames,
  onSwitch,
  onDismiss,
  className,
}: {
  kind: "insecure" | "failed";
  /** 打洞失败的设备名,用于说清楚是哪几台 */
  peerNames: string[];
  onSwitch: () => void;
  onDismiss: () => void;
  className?: string;
}) {
  const insecure = kind === "insecure";
  const who =
    peerNames.length === 0
      ? "对方设备"
      : peerNames.length <= 2
        ? peerNames.join("、")
        : `${peerNames.slice(0, 2).join("、")} 等 ${peerNames.length} 台设备`;

  return (
    <section
      role="alert"
      className={cn(
        "animate-rise rounded-2xl border border-active/40 bg-active/8 p-4 sm:p-5",
        className,
      )}
    >
      <div className="flex gap-3">
        <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-active/15 text-active">
          {insecure ? (
            <TriangleAlert className="size-4" aria-hidden />
          ) : (
            <ShieldOff className="size-4" aria-hidden />
          )}
        </span>

        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">
            {insecure
              ? "这个页面不是 HTTPS,直连多半用不了"
              : `和 ${who} 没能建立直连`}
          </p>
          <p className="mt-1 text-[13px] leading-relaxed text-fg-muted">
            {insecure
              ? "浏览器只在安全上下文(HTTPS 或 localhost)里开放 WebRTC。换成上传模式可以照常传,代价是文件会明文经过服务器。"
              : "通常是 VPN 或防火墙把打洞的 UDP 挡掉了。换成上传模式一定能传,代价是文件会明文存到服务器上,房间关闭后删除。"}
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              onClick={onSwitch}
              className="bg-active text-white hover:bg-active/85"
            >
              <CloudUpload className="size-4" />
              切换到上传模式
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={onDismiss}
              className="text-fg-muted"
            >
              继续用直连
            </Button>
            <span className="text-xs text-faint">
              切换会同步给房间里所有设备
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
