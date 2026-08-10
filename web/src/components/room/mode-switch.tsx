import { AlertTriangle, ChevronDown, CloudUpload, Zap } from "lucide-react";
import type { RoomMode } from "@/core/types";
import { cn } from "@/lib/utils";

/**
 * 房间传输模式切换(PROTOCOL.md §8)。
 *
 * 用 radio 而不是开关:两个模式是并列的取舍关系,不是「功能开/关」。
 * 每张卡片都要把代价写在正面 —— 直连可能连不通,上传会明文落盘。
 * 选中上传模式后,下面那块告知是**常驻**的,不能收起,这是知情同意。
 *
 * 模式是房间级的:任何人切,全房间跟着变。
 */

interface Spec {
  mode: RoomMode;
  icon: typeof Zap;
  title: string;
  tagline: string;
  /** 正面写清楚的两条:一条好处,一条代价 */
  pros: string;
  cons: string;
}

const SPECS: readonly Spec[] = [
  {
    mode: "direct",
    icon: Zap,
    title: "直连模式",
    tagline: "默认",
    pros: "文件在两台设备之间直接跑,DTLS 端到端加密,服务器看不到内容。",
    cons: "企业 VPN、严格防火墙下可能连不通。",
  },
  {
    mode: "relay",
    icon: CloudUpload,
    title: "上传模式",
    tagline: "一定能用",
    pros: "先传到服务器,对方再下载。任何网络环境都能用。",
    cons: "文件会明文存在服务器磁盘上,房间关闭后删除。",
  },
] as const;

/** §8.1 的取舍表,原样呈现,不做美化删减 */
const COMPARISON: readonly (readonly [string, string, string])[] = [
  ["文件是否经过服务器", "否", "是,落磁盘"],
  ["服务器能否看到内容", "否(DTLS 端到端)", "能,是明文"],
  ["VPN / 严格防火墙", "可能失败", "可用"],
  ["速度", "受限于两端直连带宽", "受限于服务器带宽"],
  ["文件保留", "不适用", "房间销毁时立即删除"],
] as const;

export function ModeSwitch({
  mode,
  onChange,
  className,
}: {
  mode: RoomMode;
  onChange: (mode: RoomMode) => void;
  className?: string;
}) {
  return (
    <section className={cn("glass rounded-2xl p-4 sm:p-5", className)}>
      <div className="flex items-baseline justify-between gap-3 px-1 pb-3">
        <p className="eyebrow">传输方式</p>
        <p className="text-xs text-faint">房间里所有设备共用一种</p>
      </div>

      <div
        role="radiogroup"
        aria-label="房间传输方式"
        className="grid gap-2 sm:grid-cols-2"
      >
        {SPECS.map((spec) => (
          <ModeCard
            key={spec.mode}
            spec={spec}
            checked={mode === spec.mode}
            onSelect={() => onChange(spec.mode)}
          />
        ))}
      </div>

      {mode === "relay" ? (
        <div className="animate-rise mt-3 flex gap-3 rounded-xl border border-active/40 bg-active/8 px-4 py-3">
          <AlertTriangle
            className="mt-0.5 size-4 shrink-0 text-active"
            aria-hidden
          />
          <div className="text-[13px] leading-relaxed">
            <p className="font-medium text-active">
              这个模式下,文件是明文存在服务器上的
            </p>
            <p className="mt-1 text-fg-muted">
              文件先完整上传到服务器磁盘,不加密,服务器在文件存在期间能读到内容。
              房间关闭(最后一人离开,或 15
              分钟没有活动)时会立即删除。要传敏感内容,请用直连模式。
            </p>
          </div>
        </div>
      ) : (
        <p className="mt-3 px-1 text-[13px] leading-relaxed text-fg-muted">
          文件不会上传到服务器,服务器只负责牵线。如果连不通,再换上传模式。
        </p>
      )}

      <details className="group mt-3">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 px-1 text-xs text-faint transition-colors hover:text-fg-muted">
          <ChevronDown
            className="size-3.5 transition-transform group-open:rotate-180"
            aria-hidden
          />
          两种模式的完整对比
        </summary>
        <table className="mt-2 w-full border-separate border-spacing-0 text-left text-[12px]">
          <thead>
            <tr className="text-faint">
              <th className="w-1/3 py-1.5 pr-2 font-normal" />
              <th className="py-1.5 pr-2 font-medium text-neon">直连模式</th>
              <th className="py-1.5 font-medium text-active">上传模式</th>
            </tr>
          </thead>
          <tbody>
            {COMPARISON.map(([label, direct, relay]) => (
              <tr key={label} className="align-top">
                <td className="border-t border-line-soft py-1.5 pr-2 text-faint">
                  {label}
                </td>
                <td className="border-t border-line-soft py-1.5 pr-2 text-fg-muted">
                  {direct}
                </td>
                <td className="border-t border-line-soft py-1.5 text-fg-muted">
                  {relay}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}

function ModeCard({
  spec,
  checked,
  onSelect,
}: {
  spec: Spec;
  checked: boolean;
  onSelect: () => void;
}) {
  const relay = spec.mode === "relay";
  const Icon = spec.icon;

  return (
    <label
      className={cn(
        "relative flex cursor-pointer gap-3 rounded-xl border bg-surface-1/50 p-3.5 transition-colors",
        "hover:bg-surface-2/60 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2",
        checked
          ? relay
            ? "border-active/70 bg-active/8 has-[:focus-visible]:outline-active"
            : "border-neon/70 bg-neon/8 has-[:focus-visible]:outline-neon"
          : "border-line-soft",
      )}
    >
      <input
        type="radio"
        name="room-mode"
        value={spec.mode}
        checked={checked}
        onChange={onSelect}
        className="sr-only"
      />

      {/* 自绘的 radio 圆点:原生控件在暗色下没法统一 */}
      <span
        aria-hidden
        className={cn(
          "mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border transition-colors",
          checked
            ? relay
              ? "border-active"
              : "border-neon"
            : "border-line bg-surface-2",
        )}
      >
        {checked && (
          <span
            className={cn(
              "size-2 rounded-full",
              relay ? "bg-active" : "bg-neon",
            )}
          />
        )}
      </span>

      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <Icon
            className={cn(
              "size-4 shrink-0",
              checked ? (relay ? "text-active" : "text-neon") : "text-faint",
            )}
            aria-hidden
          />
          <span className="text-sm font-medium">{spec.title}</span>
          <span
            className={cn(
              "rounded-full px-1.5 py-0.5 text-[10px] tracking-wide",
              checked
                ? relay
                  ? "bg-active/15 text-active"
                  : "bg-neon/15 text-neon"
                : "bg-surface-2 text-faint",
            )}
          >
            {spec.tagline}
          </span>
        </span>
        <span className="mt-1.5 block text-[13px] leading-relaxed text-fg-muted">
          {spec.pros}
        </span>
        <span
          className={cn(
            "mt-1 block text-[12px] leading-relaxed",
            relay ? "text-active/85" : "text-faint",
          )}
        >
          {spec.cons}
        </span>
      </span>
    </label>
  );
}
