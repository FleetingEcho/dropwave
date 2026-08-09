import { useCallback } from "react";
import { toast } from "sonner";
import { CHUNK_SIZE, type FileMeta } from "@/core/types";
import { useEngine } from "@/lib/engine-context";
import { makeSinkFactory, requestDirectory } from "@/core";
import { localIdentity } from "@/lib/identity";
import { progressBus } from "@/lib/progress-bus";
import { useUiStore, type IncomingOffer } from "@/store/ui-store";

/** File[] → FileMeta[],供 UI 立即渲染,不等引擎回执 */
export function toFileMetas(files: File[]): FileMeta[] {
  return files.map((file, index) => ({
    id: index,
    name: file.webkitRelativePath || file.name,
    size: file.size,
    mime: file.type || "application/octet-stream",
    lastModified: file.lastModified,
    chunks: Math.max(1, Math.ceil(file.size / CHUNK_SIZE)),
  }));
}

export interface RoomActions {
  createRoom(): void;
  joinRoom(code: string): void;
  leaveRoom(): void;
  sendFiles(files: File[]): void;
  sendText(body: string): void;
  acceptOffer(offer: IncomingOffer): void;
  rejectOffer(offer: IncomingOffer): void;
}

export function useRoomActions(): RoomActions {
  const engine = useEngine();

  const createRoom = useCallback(() => {
    const { name, kind } = localIdentity();
    useUiStore.getState().beginCreate();
    void engine.createRoom(name, kind).catch((error: unknown) => {
      useUiStore.getState().roomFailed({
        code: "connect_failed",
        message: error instanceof Error ? error.message : "无法连接到信令服务",
      });
    });
  }, [engine]);

  const joinRoom = useCallback(
    (code: string) => {
      const { name, kind } = localIdentity();
      useUiStore.getState().beginJoin();
      void engine.joinRoom(code, name, kind).catch((error: unknown) => {
        useUiStore.getState().roomFailed({
          code: "connect_failed",
          message: error instanceof Error ? error.message : "无法连接到信令服务",
        });
      });
    },
    [engine],
  );

  const leaveRoom = useCallback(() => {
    engine.leaveRoom();
    progressBus.reset();
  }, [engine]);

  const sendFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      const state = useUiStore.getState();
      if (state.peers.length === 0) {
        toast("房间里还没有别的设备", {
          description: "把房间码给对面,连上之后再发。",
        });
        return;
      }
      const metas = toFileMetas(files);
      const total = metas.reduce((sum, m) => sum + m.size, 0);

      void engine
        .sendFiles(files)
        .then((batchId) => {
          useUiStore.getState().addTransfer({
            batchId,
            peerId: state.peers[0]?.id ?? "",
            direction: "send",
            files: metas,
            total,
            status: "pending",
            startedAt: Date.now(),
          });
        })
        .catch((error: unknown) => {
          toast.error("这批文件没发出去", {
            description:
              error instanceof Error ? error.message : "链路中断,重试一次。",
          });
        });
    },
    [engine],
  );

  const sendText = useCallback(
    (body: string) => {
      const trimmed = body.trim();
      if (!trimmed) return;
      engine.sendText(trimmed);
      useUiStore.getState().addMessage({
        id: `local-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        from: "self",
        body: trimmed,
        at: Date.now(),
      });
    },
    [engine],
  );

  /**
   * ⚠️ 用户手势关键路径。
   * requestDirectory() 必须是这个 handler 里的第一个同步调用 ——
   * 任何 await 之后再弹目录选择器,浏览器都会拒绝。
   */
  const acceptOffer = useCallback(
    (offer: IncomingOffer) => {
      const dirPromise = requestDirectory();
      const sink = makeSinkFactory(dirPromise);

      const store = useUiStore.getState();
      store.dropOffer(offer.batchId);
      store.addTransfer({
        batchId: offer.batchId,
        peerId: offer.from,
        direction: "recv",
        files: offer.files,
        total: offer.files.reduce((sum, f) => sum + f.size, 0),
        status: "pending",
        startedAt: Date.now(),
      });

      if (dirPromise) {
        // 用户在系统目录选择器里点了取消
        dirPromise.catch(() => {
          engine.rejectBatch(offer.from, offer.batchId, "未选择保存位置");
          useUiStore.getState().removeTransfer(offer.batchId);
          toast("没有选保存位置,这批文件已拒收");
        });
      } else {
        toast("这个浏览器不支持直接写盘", {
          description: "文件会先收进内存,传完自动下载。",
        });
      }

      engine.acceptBatch(offer.from, offer.batchId, sink);
    },
    [engine],
  );

  const rejectOffer = useCallback(
    (offer: IncomingOffer) => {
      engine.rejectBatch(offer.from, offer.batchId, "对方拒收");
      useUiStore.getState().dropOffer(offer.batchId);
    },
    [engine],
  );

  return {
    createRoom,
    joinRoom,
    leaveRoom,
    sendFiles,
    sendText,
    acceptOffer,
    rejectOffer,
  };
}
