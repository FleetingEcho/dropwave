/** 展示层的数字格式化。所有输出都用于 .num(tabular-nums)容器,宽度稳定。 */

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** 1024 进制,始终两位有效小数以内,避免宽度跳动 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${BYTE_UNITS[unit] ?? "B"}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "0 B/s";
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** 剩余时间。超过一小时按小时显示,未知返回 "--" */
export function formatEta(remainingBytes: number, bps: number): string {
  if (bps <= 0 || !Number.isFinite(bps) || remainingBytes <= 0) return "--";
  const seconds = Math.round(remainingBytes / bps);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    return `${m}m ${String(seconds % 60).padStart(2, "0")}s`;
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

export function formatPercent(ratio: number): string {
  const pct = Math.max(0, Math.min(1, ratio)) * 100;
  return `${pct.toFixed(pct >= 100 || pct === 0 ? 0 : 1)}%`;
}

/** 文件名过长时保留扩展名,中间省略 */
export function truncateMiddle(name: string, max = 40): string {
  if (name.length <= max) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : "";
  const head = name.slice(0, Math.max(4, max - ext.length - 4));
  return `${head}…${ext}`;
}
