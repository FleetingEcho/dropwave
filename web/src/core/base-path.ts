//! 部署基路径。
//!
//! DropWave 可能被挂在子路径下(例如 `https://host/dropwave/`),此时
//! WebSocket 和 `/api/rooms/…` 都必须带上同一个前缀,否则会打到反代的
//! 根站点上去。前缀由 vite 的 `base` 配置决定,构建期注入。
//!
//! 反代那一侧负责把前缀剥掉(Caddy 的 `handle_path /dropwave/*`),
//! 所以**服务端始终按根路径提供服务**,不需要任何配套改动。

/// 归一化后的基路径:根部署是 `""`,子路径部署是 `"/dropwave"`(无尾斜杠)。
///
/// vite 保证 `BASE_URL` 一定以 `/` 结尾;根部署时它就是 `"/"`,
/// 去掉尾斜杠正好得到空串,拼接结果与改造前完全一致 —— 这也是
/// 既有单测不用改的原因。
export const BASE_PATH: string = (import.meta.env.BASE_URL || "/").replace(
  /\/+$/,
  "",
);

/// 把一个根路径(必须以 `/` 开头)拼上部署前缀。
export function withBase(path: string): string {
  return `${BASE_PATH}${path}`;
}
