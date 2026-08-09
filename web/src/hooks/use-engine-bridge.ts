import { useEffect } from "react";
import { toast } from "sonner";
import { useEngine } from "@/lib/engine-context";
import { progressBus } from "@/lib/progress-bus";
import { useUiStore } from "@/store/ui-store";

/** 单个文件的进度也走总线,key 形如 `batchId:fileId` */
export function fileProgressKey(batchId: string, fileId: number): string {
  return `${batchId}:${fileId}`;
}

/**
 * 引擎 → store 的唯一桥接点。
 *
 * 高频事件(batch:progress / file:progress)只写进度总线,
 * 仅在状态真正迁移(pending → active)时才碰 store。
 */
export function useEngineBridge(): void {
  const engine = useEngine();

  useEffect(() => {
    const store = useUiStore.getState;

    const unsubscribers = [
      engine.on("room:joined", ({ room, self }) => {
        store().roomJoined(room, self);
      }),

      engine.on("room:error", ({ code, message }) => {
        store().roomFailed({ code, message });
      }),

      engine.on("room:closed", () => {
        progressBus.reset();
        store().roomClosed();
      }),

      engine.on("peer:joined", ({ peer }) => {
        store().peerJoined(peer);
      }),

      engine.on("peer:left", ({ id }) => {
        const gone = store().peers.find((p) => p.id === id);
        store().peerLeft(id);
        if (gone) toast(`${gone.name} 离开了房间`);
      }),

      engine.on("peer:state", ({ id, state }) => {
        store().peerState(id, state);
      }),

      engine.on("batch:incoming", (offer) => {
        store().pushOffer(offer);
      }),

      engine.on("batch:progress", ({ batchId, sent, total, bps }) => {
        progressBus.publish(batchId, { sent, total, bps });
        const entry = store().transfers.find((t) => t.batchId === batchId);
        if (entry && entry.status === "pending") {
          store().markTransfer(batchId, "active");
        }
      }),

      engine.on("file:progress", ({ batchId, fileId, received, total }) => {
        progressBus.publish(fileProgressKey(batchId, fileId), {
          sent: received,
          total,
          bps: 0,
        });
      }),

      engine.on("batch:done", ({ batchId }) => {
        const entry = store().transfers.find((t) => t.batchId === batchId);
        if (entry) {
          progressBus.publish(batchId, {
            sent: entry.total,
            total: entry.total,
            bps: 0,
          });
        }
        store().markTransfer(batchId, "done");
      }),

      engine.on("batch:failed", ({ batchId, reason }) => {
        store().markTransfer(batchId, "failed", reason);
      }),

      engine.on("text:received", ({ from, id, body, at }) => {
        store().addMessage({ id, from, body, at });
      }),
    ];

    return () => {
      for (const off of unsubscribers) off();
    };
  }, [engine]);
}
