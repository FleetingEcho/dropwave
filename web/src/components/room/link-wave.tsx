import { useEffect, useRef } from "react";
import { progressBus } from "@/lib/progress-bus";
import { formatSpeed } from "@/lib/format";
import { useReducedMotion } from "@/hooks/use-reduced-motion";
import { cn } from "@/lib/utils";

/**
 * 主视觉 —— 链路波形。
 *
 * 这是产品的记忆点:房间建立后是一条带呼吸的信号线,一有传输就变成
 * 流动光带,**速率越高流动越快、振幅越大**。性能数据本身就是动效,
 * 不需要另外画一个装饰性的图形。
 *
 * 全程在 canvas 里读进度总线,不触发任何 React re-render。
 */

/** `upload` = 房间处于上传中转模式,链路是「设备 ↔ 服务器」而不是端到端 */
export type WaveQuality = "waiting" | "direct" | "relayed" | "upload";

interface Palette {
  neon: string;
  neonDim: string;
  active: string;
  relay: string;
}

function readPalette(): Palette {
  const style = getComputedStyle(document.documentElement);
  const get = (name: string, fallback: string): string =>
    style.getPropertyValue(name).trim() || fallback;
  return {
    neon: get("--neon", "oklch(0.78 0.19 165)"),
    neonDim: get("--neon-dim", "oklch(0.62 0.13 165)"),
    active: get("--active", "oklch(0.70 0.24 340)"),
    relay: get("--relay", "oklch(0.72 0.09 85)"),
  };
}

/** B/s → 0..1。对数刻度,0 ≈ 静止,1 ≈ 120 MB/s */
function normalizeSpeed(bps: number): number {
  if (bps <= 0) return 0;
  const mb = bps / (1024 * 1024);
  return Math.min(1, Math.log10(1 + mb) / Math.log10(121));
}

export function LinkWave({
  quality,
  className,
}: {
  quality: WaveQuality;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const speedRef = useRef<HTMLSpanElement>(null);
  const stateRef = useRef<HTMLSpanElement>(null);
  const qualityRef = useRef<WaveQuality>(quality);
  qualityRef.current = quality;
  const reduced = useReducedMotion();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const palette = readPalette();
    let width = 0;
    let height = 0;
    let raf = 0;
    let phase = 0;
    let smoothed = 0;
    let last = performance.now();

    const resize = (): void => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, rect.width);
      height = Math.max(1, rect.height);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();

    const draw = (now: number): void => {
      const dt = Math.min(64, now - last);
      last = now;

      const bps = progressBus.totalBps();
      const target = normalizeSpeed(bps);
      // 速率变化做低通,避免抖动直接抖到画面上
      smoothed += (target - smoothed) * (1 - Math.exp(-dt / 220));

      const flowing = smoothed > 0.01;
      const relayed = qualityRef.current === "relayed";
      const upload = qualityRef.current === "upload";
      const waiting = qualityRef.current === "waiting";

      if (!reduced) phase += (dt / 1000) * (0.7 + smoothed * 11);

      ctx.clearRect(0, 0, width, height);
      const mid = height / 2;

      // 基线:静止时的参照
      ctx.save();
      ctx.globalAlpha = 0.22;
      ctx.strokeStyle = palette.neonDim;
      ctx.lineWidth = 1;
      ctx.setLineDash([1, 5]);
      ctx.beginPath();
      ctx.moveTo(0, mid);
      ctx.lineTo(width, mid);
      ctx.stroke();
      ctx.restore();

      const amplitude = flowing
        ? (height / 2 - 8) * (0.22 + smoothed * 0.72)
        : 2.2;
      const k = (Math.PI * 2) / (width / (1.6 + smoothed * 5));

      // 静止时:一次呼吸脉冲沿链路缓慢巡游
      const breathX = reduced
        ? width * 0.5
        : ((now % 3400) / 3400) * (width * 1.2) - width * 0.1;
      const sigma = width * 0.09;

      const gradient = ctx.createLinearGradient(0, 0, width, 0);
      if (upload) {
        // 上传模式整条走洋红,提示这条路径经过服务器
        gradient.addColorStop(0, palette.active);
        gradient.addColorStop(0.5, palette.neon);
        gradient.addColorStop(1, palette.active);
      } else if (waiting && !flowing) {
        gradient.addColorStop(0, palette.neonDim);
        gradient.addColorStop(1, palette.neonDim);
      } else if (relayed) {
        gradient.addColorStop(0, palette.relay);
        gradient.addColorStop(0.5, palette.neon);
        gradient.addColorStop(1, palette.relay);
      } else {
        gradient.addColorStop(0, palette.neon);
        gradient.addColorStop(0.55, flowing ? palette.active : palette.neon);
        gradient.addColorStop(1, palette.neon);
      }

      const pointAt = (x: number): number => {
        const env = Math.sin((Math.PI * x) / width) ** 0.7;
        const wave =
          0.66 * Math.sin(k * x - phase) +
          0.34 * Math.sin(2.3 * k * x - 1.7 * phase + 0.9);
        const bump = flowing
          ? 0
          : Math.exp(-((x - breathX) ** 2) / (2 * sigma * sigma)) *
            (height / 2 - 10) *
            0.55;
        return mid - (wave * amplitude + bump * Math.sin(k * x - phase)) * env;
      };

      const trace = (lineWidth: number, alpha: number, blur: number): void => {
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = gradient;
        ctx.lineWidth = lineWidth;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        if (blur > 0) {
          ctx.shadowBlur = blur;
          ctx.shadowColor = upload
            ? palette.active
            : relayed
              ? palette.relay
              : palette.neon;
        }
        ctx.beginPath();
        const step = Math.max(1, width / 320);
        for (let x = 0; x <= width; x += step) {
          const y = pointAt(x);
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      };

      if (flowing) trace(9, 0.16, 24); // 外发光
      trace(flowing ? 2 : 1.5, flowing ? 1 : 0.75, flowing ? 12 : 6);

      // 传输中:一颗随流速前进的光点,给速度一个可数的锚
      if (flowing && !reduced) {
        const px = ((phase * 26) % (width + 80)) - 40;
        if (px >= 0 && px <= width) {
          ctx.save();
          ctx.globalAlpha = 0.9;
          ctx.fillStyle = palette.active;
          ctx.shadowBlur = 18;
          ctx.shadowColor = palette.active;
          ctx.beginPath();
          ctx.arc(px, pointAt(px), 3, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }

      // 读数直接写 DOM
      const speedEl = speedRef.current;
      if (speedEl) {
        const next = flowing ? formatSpeed(bps) : "待命";
        if (speedEl.textContent !== next) speedEl.textContent = next;
        // 上传模式下读数也跟着换成洋红,和波形保持一致
        const tint = upload ? palette.active : "";
        if (speedEl.style.color !== tint) speedEl.style.color = tint;
      }
      const stateEl = stateRef.current;
      if (stateEl) {
        const next = upload
          ? flowing
            ? "正在上传到服务器"
            : "上传中转模式"
          : flowing
            ? relayed
              ? "经服务器中继"
              : "点对点直传"
            : waiting
              ? "等待设备加入"
              : "链路已就绪";
        if (stateEl.textContent !== next) stateEl.textContent = next;
      }

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [reduced]);

  return (
    <div className={cn("relative", className)}>
      <canvas
        ref={canvasRef}
        className="block h-28 w-full sm:h-36"
        role="img"
        aria-label="链路状态与实时速率"
      />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between gap-3">
        <span ref={stateRef} className="eyebrow">
          链路
        </span>
        <span
          ref={speedRef}
          className="num text-lg leading-none font-medium text-neon sm:text-xl"
        >
          待命
        </span>
      </div>
    </div>
  );
}
