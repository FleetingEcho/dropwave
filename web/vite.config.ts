import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "./src") } },
  build: { target: "es2022", assetsDir: "assets", sourcemap: false },
  worker: { format: "es" },
  server: {
    port: 5173,
    proxy: { "/ws": { target: "ws://127.0.0.1:8080", ws: true } },
  },
});
