import { useEffect, useMemo, useRef } from "react";
import { encodeQr } from "@/lib/qr";
import { cn } from "@/lib/utils";

/**
 * 二维码。自绘,不依赖任何外部脚本或字体 —— 整个前端要打进单二进制离线跑。
 * 深色底上用浅色模块,四周留 3 模块静区(比标准的 4 略紧,视觉更聚)。
 */
export function QrCode({
  value,
  size = 168,
  className,
}: {
  value: string;
  /** CSS 像素边长 */
  size?: number;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const matrix = useMemo(() => {
    try {
      return encodeQr(value);
    } catch {
      return null;
    }
  }, [value]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !matrix) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const quiet = 3;
    const modules = matrix.size + quiet * 2;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    // 取整,避免模块之间出现半像素缝
    const scale = Math.max(1, Math.floor((size * dpr) / modules));
    const px = modules * scale;

    canvas.width = px;
    canvas.height = px;
    ctx.fillStyle = "#0b0d12";
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = "#e8fff5";
    for (let r = 0; r < matrix.size; r += 1) {
      for (let c = 0; c < matrix.size; c += 1) {
        if (!matrix.modules[r * matrix.size + c]) continue;
        ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
  }, [matrix, size]);

  if (!matrix) return null;

  return (
    <canvas
      ref={canvasRef}
      style={{ width: size, height: size }}
      className={cn("rounded-lg", className)}
      role="img"
      aria-label="扫码加入房间"
    />
  );
}
