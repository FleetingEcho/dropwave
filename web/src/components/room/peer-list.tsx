import { AnimatePresence, motion } from "motion/react";
import { UsersRound } from "lucide-react";
import { MAX_ROOM_SIZE, type Peer, type PeerState } from "@/core/types";
import { DeviceIcon } from "@/components/common/device-icon";
import { LinkBadge } from "@/components/common/link-badge";
import { useReducedMotion } from "@/hooks/use-reduced-motion";
import { cn } from "@/lib/utils";

/**
 * 在线设备。中继链路整行降饱和 —— 让「这条路在烧服务器带宽」一眼可见。
 */
export function PeerList({
  self,
  peers,
  states,
  className,
}: {
  self: Peer | null;
  peers: Peer[];
  states: Record<string, PeerState>;
  className?: string;
}) {
  const reduced = useReducedMotion();
  const transition = reduced ? { duration: 0 } : { duration: 0.22 };

  return (
    <section className={cn("glass flex flex-col rounded-2xl", className)}>
      <header className="flex items-center justify-between px-5 pt-5 pb-3">
        <p className="eyebrow">在线设备</p>
        <span className="num text-xs text-faint">
          {peers.length + (self ? 1 : 0)} / {MAX_ROOM_SIZE}
        </span>
      </header>

      <ul className="flex flex-col gap-1 px-3 pb-3">
        {self && (
          <li className="flex items-center gap-3 rounded-xl px-2 py-2.5">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-neon/12 text-neon">
              <DeviceIcon kind={self.kind} className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">
                {self.name}
              </span>
              <span className="block text-xs text-faint">这台设备</span>
            </span>
          </li>
        )}

        <AnimatePresence initial={false}>
          {peers.map((peer) => {
            const state = states[peer.id] ?? "connecting";
            return (
              <motion.li
                key={peer.id}
                layout={!reduced}
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, height: 0 }}
                transition={transition}
                className={cn(
                  "flex items-center gap-3 rounded-xl px-2 py-2.5",
                  state === "relayed" && "saturate-[0.8]",
                  (state === "failed" || state === "closed") && "opacity-55",
                )}
              >
                <span
                  className={cn(
                    "grid size-9 shrink-0 place-items-center rounded-lg bg-surface-2 text-fg-muted",
                    state === "direct" && "text-neon",
                    state === "relayed" && "text-relay",
                  )}
                >
                  <DeviceIcon kind={peer.kind} className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    {peer.name}
                  </span>
                </span>
                <LinkBadge state={state} />
              </motion.li>
            );
          })}
        </AnimatePresence>
      </ul>

      {peers.length === 0 && (
        <div className="flex flex-col items-center gap-2 px-6 pb-7 text-center">
          <UsersRound className="size-5 text-faint" aria-hidden />
          <p className="text-sm text-fg-muted">还没有别的设备</p>
          <p className="text-xs leading-relaxed text-faint">
            把房间码给对面。加进来之后,这里会显示走的是直连还是中继。
          </p>
        </div>
      )}
    </section>
  );
}
