import type { DeviceKind } from "@/core/types";

/**
 * 无需登录的临时身份:形容词 + 动物。
 * 由 peerId 决定,同一个 peer 在任何一端看到的名字一致。
 */

const ADJECTIVES = [
  "沉稳的",
  "灵敏的",
  "安静的",
  "轻快的",
  "耐心的",
  "机敏的",
  "笃定的",
  "温吞的",
  "利落的",
  "散漫的",
  "谨慎的",
  "热心的",
] as const;

const ANIMALS = [
  "海獭",
  "山雀",
  "貘",
  "狐猴",
  "羊驼",
  "犀鸟",
  "水豚",
  "雪鸮",
  "鼹鼠",
  "海豹",
  "刺猬",
  "鹈鹕",
  "麋鹿",
  "浣熊",
  "鲸头鹳",
  "长臂猿",
] as const;

function hash32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function animalName(seed: string): string {
  const h = hash32(seed);
  const adj = ADJECTIVES[h % ADJECTIVES.length] ?? "沉稳的";
  const animal = ANIMALS[(h >>> 8) % ANIMALS.length] ?? "海獭";
  return `${adj}${animal}`;
}

/** 从 UA / 视口猜设备类型。猜错的代价只是一个图标,不做过度推断。 */
export function detectDeviceKind(): DeviceKind {
  if (typeof navigator === "undefined") return "desktop";
  const ua = navigator.userAgent;
  if (/iPad|Tablet/i.test(ua)) return "tablet";
  if (/Android/i.test(ua) && !/Mobile/i.test(ua)) return "tablet";
  if (/iPhone|iPod|Android.+Mobile|Windows Phone/i.test(ua)) return "phone";
  if (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return "tablet";
  if (/Mac OS X|Macintosh/i.test(ua)) return "laptop";
  return "desktop";
}

/** 本机身份:一次会话内稳定,存 sessionStorage,刷新不改名 */
export function localIdentity(): { name: string; kind: DeviceKind } {
  const KEY = "dropwave:identity";
  try {
    const cached = sessionStorage.getItem(KEY);
    if (cached) return JSON.parse(cached) as { name: string; kind: DeviceKind };
  } catch {
    /* sessionStorage 不可用(无痕/沙箱)时直接现算 */
  }
  const identity = {
    name: animalName(
      `${Math.random()}-${Date.now()}-${navigator.userAgent.length}`,
    ),
    kind: detectDeviceKind(),
  };
  try {
    sessionStorage.setItem(KEY, JSON.stringify(identity));
  } catch {
    /* 忽略 */
  }
  return identity;
}
