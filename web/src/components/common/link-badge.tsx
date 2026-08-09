import { Loader2, ServerCog, ShieldOff, Zap } from "lucide-react";
import type { PeerState } from "@/core/types";
import { cn } from "@/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * 链路徽章。
 *
 * 不用「已连接 / 未连接」这种系统视角的词 —— 用户真正需要知道的是
 * 这条链路走的是哪条路:直连(不花服务器带宽、最快)还是中继
 * (经服务器转发)。中继态整体降饱和,并给出服务器图标,让代价被看见。
 */

interface Spec {
  label: string;
  detail: string;
  icon: typeof Zap;
  className: string;
  /** 链路示意图的中段样式 */
  line: "solid" | "dashed" | "pulse" | "broken";
}

const SPECS: Record<PeerState, Spec> = {
  connecting: {
    label: "打洞中",
    detail: "正在协商直连路径,通常一两秒。",
    icon: Loader2,
    className: "text-faint",
    line: "pulse",
  },
  direct: {
    label: "直连",
    detail: "数据点对点直达,不经过服务器。",
    icon: Zap,
    className: "text-neon",
    line: "solid",
  },
  relayed: {
    label: "中继",
    detail: "直连没打通,数据经服务器转发。内容仍是端到端加密的,但会占用服务器带宽,速度通常更慢。",
    icon: ServerCog,
    className: "text-relay",
    line: "dashed",
  },
  failed: {
    label: "连不上",
    detail: "链路建立失败。让对方刷新页面重新加入房间。",
    icon: ShieldOff,
    className: "text-destructive",
    line: "broken",
  },
  closed: {
    label: "已断开",
    detail: "对方已离线。",
    icon: ShieldOff,
    className: "text-faint",
    line: "broken",
  },
};

function LinkGlyph({ line }: { line: Spec["line"] }) {
  return (
    <svg
      viewBox="0 0 34 8"
      className="h-2 w-[34px] shrink-0 overflow-visible"
      aria-hidden
    >
      <circle cx="2" cy="4" r="2" fill="currentColor" />
      <circle cx="32" cy="4" r="2" fill="currentColor" />
      <line
        x1="5"
        y1="4"
        x2="29"
        y2="4"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeDasharray={
          line === "dashed" ? "2 3" : line === "broken" ? "1 4" : undefined
        }
        opacity={line === "broken" ? 0.4 : line === "pulse" ? 0.55 : 0.9}
        className={line === "pulse" ? "animate-breathe" : undefined}
      />
      {line === "dashed" && (
        <rect
          x="15"
          y="1.2"
          width="4"
          height="5.6"
          rx="1"
          fill="currentColor"
          opacity="0.9"
        />
      )}
    </svg>
  );
}

export function LinkBadge({
  state,
  className,
}: {
  state: PeerState;
  className?: string;
}) {
  const spec = SPECS[state];
  const Icon = spec.icon;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            "inline-flex cursor-help items-center gap-1.5 rounded-full border border-line-soft bg-surface-2/60 px-2 py-0.5",
            spec.className,
            state === "relayed" && "saturate-[0.75]",
            className,
          )}
        >
          <Icon
            className={cn("size-3", state === "connecting" && "animate-spin")}
          />
          <LinkGlyph line={spec.line} />
          <span className="text-[11px] font-medium tracking-wide">
            {spec.label}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-60">
        {spec.detail}
      </TooltipContent>
    </Tooltip>
  );
}
