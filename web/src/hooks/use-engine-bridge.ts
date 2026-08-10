import { useEffect } from "react";
import { toast } from "sonner";
import { useEngine } from "@/lib/engine-context";
import { progressBus } from "@/lib/progress-bus";
import { useUiStore } from "@/store/ui-store";

/** 单个文件的进度也走总线,key 形如 `batchId:fileId` */
export function fileProgressKey(batchId: string, fileId: number): string {
  return `${batchId}:${fileId}`;
}

/** 上传进度的总线 key,加前缀避免和 batchId 撞车 */
export function uploadProgressKey(uploadId: string): string {
  return `upload:${uploadId}`;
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
        const before = store().peerStates[id];
        store().peerState(id, state);

        // 直连打不通是上传模式存在的全部理由,所以这里必须给出口,
        // 而不是只留一个红色的「连不上」徽章让用户干瞪眼。
        if (state === "failed" && before !== "failed" && store().mode === "direct") {
          const who = store().peers.find((p) => p.id === id)?.name ?? "对方设备";
          toast.error(`和 ${who} 没能建立直连`, {
            id: "direct-failed",
            duration: 12_000,
            description: "多半是 VPN 或防火墙挡住了打洞。换成上传模式就能传。",
            action: {
              label: "切到上传模式",
              onClick: () => engine.setMode("relay"),
            },
          });
        }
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

      // ── 上传模式(PROTOCOL.md §8)──

      engine.on("mode:changed", ({ mode, by }) => {
        const state = store();
        if (state.mode === mode) return;
        state.modeChanged(mode);

        // by === null 是进房间时同步到的既有模式,没人「刚切」,不能报;
        // by === 自己 时按钮上已有反馈,也不用报。只有别人切了才提示。
        if (by === null || by === state.self?.id) return;

        const who = state.peers.find((p) => p.id === by)?.name ?? "另一台设备";
        const label = mode === "relay" ? "上传模式" : "直连模式";

        if (mode === "relay") {
          toast.warning(`${who} 切换到了${label}`, {
            id: "mode-changed",
            duration: 10_000,
            description: "接下来的文件会明文存到服务器磁盘上,房间关闭后自动删除。",
          });
        } else {
          toast.success(`${who} 切换到了${label}`, {
            id: "mode-changed",
            description: "文件回到端到端直传,不再经过服务器。",
          });
        }
      }),

      engine.on("relay:progress", ({ uploadId, sent, total, bps }) => {
        progressBus.publish(uploadProgressKey(uploadId), { sent, total, bps });
        // 字节发完但服务器还没广播落地,状态迁移一次(低频,不影响进度渲染)
        if (total > 0 && sent >= total) store().uploadFinishing(uploadId);
      }),

      engine.on("relay:added", ({ file }) => {
        const state = store();
        state.relayFileAdded(file);
        if (file.from === state.self?.id) {
          // 自己的上传落地了:把进行中的条目换成文件列表里的一行
          const mine = state.uploads.find(
            (u) => u.name === file.name && u.status !== "failed",
          );
          if (mine) {
            progressBus.clear(uploadProgressKey(mine.uploadId));
            state.uploadCleared(mine.uploadId);
          }
        } else {
          const who = state.peers.find((p) => p.id === file.from)?.name ?? "对方";
          toast(`${who} 上传了 ${file.name}`, { description: "可以直接下载了。" });
        }
      }),

      engine.on("relay:removed", ({ id, by }) => {
        const state = store();
        const gone = state.relayFiles.find((f) => f.id === id);
        state.relayFileRemoved(id);
        if (gone && by !== state.self?.id) {
          const who = state.peers.find((p) => p.id === by)?.name ?? "上传者";
          toast(`${who} 删掉了 ${gone.name}`);
        }
      }),

      engine.on("relay:failed", ({ uploadId, reason }) => {
        store().uploadFailed(uploadId, reason);
        progressBus.clear(uploadProgressKey(uploadId));
        // reason 是引擎给的中文说明(配额超限 / 鉴权失败等),原样透出
        toast.error("上传失败", { description: reason });
      }),
    ];

    return () => {
      for (const off of unsubscribers) off();
    };
  }, [engine]);
}
