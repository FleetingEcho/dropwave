import { useState } from "react";
import { ArrowRight, CloudUpload, Loader2, LockKeyhole, Radio } from "lucide-react";
import { ROOM_CODE_LENGTH } from "@/core/types";
import { Button } from "@/components/ui/button";
import { RoomCodeInput } from "@/components/landing/room-code-input";
import { LinkWave } from "@/components/room/link-wave";
import { useRoomActions } from "@/hooks/use-room-actions";
import { useUiStore } from "@/store/ui-store";

/**
 * ⚠️ 文案红线(PROTOCOL.md §8.1):
 * 「零存储」「服务器只看到密文」只对**直连模式**成立。
 * 这里必须按模式分开说,不能笼统宣称。
 */
const FACTS = [
  {
    icon: LockKeyhole,
    title: "直连时端到端加密",
    body: "默认走直连:DTLS 在两端浏览器之间加密,链路退到中继服务器也只看得到密文。",
  },
  {
    icon: CloudUpload,
    title: "连不通时可以中转",
    body: "VPN 或防火墙挡住直连,就在房间里切到上传模式:文件明文存服务器,房间一关立即删除。切换时会明确告知。",
  },
  {
    icon: Radio,
    title: "一发多收",
    body: "一个房间最多 8 台设备。选一次文件,房间里所有设备同时收。",
  },
] as const;

export function LandingView() {
  const [code, setCode] = useState("");
  const pending = useUiStore((s) => s.pending);
  const fault = useUiStore((s) => s.fault);
  const clearFault = useUiStore((s) => s.clearFault);
  const { createRoom, joinRoom } = useRoomActions();

  const busy = pending !== null;
  const ready = code.length === ROOM_CODE_LENGTH;

  const submitJoin = (value: string): void => {
    if (value.length !== ROOM_CODE_LENGTH || busy) return;
    joinRoom(value);
  };

  return (
    <div className="flex flex-col gap-10 pt-10 sm:gap-14 sm:pt-16">
      <section className="max-w-2xl">
        <p className="eyebrow">浏览器之间 · 点对点</p>
        <h1 className="mt-4 text-4xl leading-[1.08] font-medium tracking-tight text-balance sm:text-6xl">
          把文件直接扔到
          <br className="hidden sm:block" />
          对面的设备上。
        </h1>
        <p className="mt-5 max-w-lg text-[15px] leading-relaxed text-fg-muted sm:text-base">
          默认点对点直连:不上传、不排队、不落盘。两台设备各开一个页面,报一次
          6 位房间码,字节就开始直接跑。直连打不通的网络,可以在房间里切到服务器中转。
        </p>
      </section>

      {fault && (
        <div
          role="alert"
          className="animate-rise flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm"
        >
          <span className="font-medium text-destructive">
            {faultTitle(fault.code)}
          </span>
          <span className="text-fg-muted">{fault.message}</span>
          <button
            type="button"
            onClick={clearFault}
            className="ml-auto text-xs text-faint underline-offset-4 hover:underline"
          >
            知道了
          </button>
        </div>
      )}

      <section className="glass grid gap-px overflow-hidden rounded-2xl bg-line-soft/60 md:grid-cols-[1fr_1fr]">
        <div className="flex flex-col justify-between gap-6 bg-surface-1/40 p-6 sm:p-8">
          <div>
            <p className="eyebrow">开一个新房间</p>
            <p className="mt-3 text-sm leading-relaxed text-fg-muted">
              拿到一串 6 位码和一张二维码,把它给要收文件的设备。
            </p>
          </div>
          <Button
            size="lg"
            onClick={createRoom}
            disabled={busy}
            className="group h-12 w-full justify-between px-5 text-[15px] font-medium"
          >
            <span>创建房间</span>
            {pending === "create" ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
            )}
          </Button>
        </div>

        <div className="flex flex-col justify-between gap-6 bg-surface-1/40 p-6 sm:p-8">
          <div>
            <p className="eyebrow">加入已有房间</p>
            <p className="mt-3 text-sm leading-relaxed text-fg-muted">
              输入对方屏幕上的房间码,或者直接扫码。
            </p>
          </div>
          <div className="flex flex-col gap-3">
            <RoomCodeInput
              value={code}
              onChange={setCode}
              onComplete={submitJoin}
              disabled={busy}
              invalid={fault?.code === "room_not_found"}
            />
            <Button
              size="lg"
              variant="secondary"
              onClick={() => submitJoin(code)}
              disabled={!ready || busy}
              className="h-11 w-full text-[15px]"
            >
              {pending === "join" ? (
                <Loader2 className="size-4 animate-spin" />
              ) : null}
              加入房间
            </Button>
          </div>
        </div>
      </section>

      <section aria-hidden className="-mx-4 sm:-mx-6">
        <LinkWave quality="waiting" className="px-4 sm:px-6" />
      </section>

      <section className="grid gap-px overflow-hidden rounded-2xl border border-line-soft bg-line-soft/60 sm:grid-cols-3">
        {FACTS.map(({ icon: Icon, title, body }) => (
          <article key={title} className="bg-surface-1/50 p-5 sm:p-6">
            <Icon className="size-4 text-neon" aria-hidden />
            <h2 className="mt-3 text-sm font-medium">{title}</h2>
            <p className="mt-1.5 text-[13px] leading-relaxed text-fg-muted">
              {body}
            </p>
          </article>
        ))}
      </section>
    </div>
  );
}

function faultTitle(code: string): string {
  switch (code) {
    case "room_not_found":
      return "这个房间码没找到";
    case "room_full":
      return "房间满了";
    case "rate_limited":
      return "试得太频繁";
    case "connect_failed":
      return "连不上服务";
    default:
      return "出了点问题";
  }
}
