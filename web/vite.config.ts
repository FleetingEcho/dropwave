import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

// 部署基路径。挂在子路径下时(反代用 handle_path 剥前缀)构建期传入,
// 例如 DROPWAVE_BASE=/dropwave/。默认根部署,dev 服务器也走这一支。
// 必须以 / 开头并以 / 结尾 —— vite 对 base 的要求,BASE_URL 也据此推导。
const base = process.env.DROPWAVE_BASE || "/";

export default defineConfig({
  base,
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "./src") } },
  build: { target: "es2022", assetsDir: "assets", sourcemap: false },
  worker: { format: "es" },
  server: {
    port: 5173,
    proxy: { "/ws": { target: "ws://127.0.0.1:8080", ws: true } },
  },
});
