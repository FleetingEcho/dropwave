import { useCallback, useEffect, useMemo } from "react";
import { toast } from "sonner";
import { useShallow } from "zustand/react/shallow";
import { DropPanel } from "@/components/room/drop-panel";
import { IncomingOfferDialog } from "@/components/room/incoming-offer-dialog";
import { LinkWave, type WaveQuality } from "@/components/room/link-wave";
import { PeerList } from "@/components/room/peer-list";
import { RoomCodePanel } from "@/components/room/room-code-panel";
import { TextStream } from "@/components/room/text-stream";
import { TransferList } from "@/components/room/transfer-list";
import { useEngine } from "@/lib/engine-context";
import { useRoomActions } from "@/hooks/use-room-actions";
import { useUiStore } from "@/store/ui-store";
import { filesFromDataTransfer } from "@/hooks/use-file-drop";

export function RoomView({ armed }: { armed: boolean }) {
  const engine = useEngine();
  const actions = useRoomActions();

  const { room, self, peers, peerStates, transfers, offers, messages } =
    useUiStore(
      useShallow((s) => ({
        room: s.room,
        self: s.self,
        peers: s.peers,
        peerStates: s.peerStates,
        transfers: s.transfers,
        offers: s.offers,
        messages: s.messages,
      })),
    );
  const clearFinished = useUiStore((s) => s.clearFinished);

  const quality: WaveQuality = useMemo(() => {
    if (peers.length === 0) return "waiting";
    const anyRelayed = peers.some((p) => peerStates[p.id] === "relayed");
    return anyRelayed ? "relayed" : "direct";
  }, [peers, peerStates]);

  const nameOf = useCallback(
    (id: string): string =>
      id === "self"
        ? (self?.name ?? "本机")
        : (peers.find((p) => p.id === id)?.name ?? "对方"),
    [peers, self],
  );

  const cancel = useCallback(
    (batchId: string) => {
      engine.cancelBatch(batchId);
      useUiStore.getState().markTransfer(batchId, "failed", "已取消");
    },
    [engine],
  );

  // 粘贴即发:图片/文件走文件通道,纯文本走控制通道
  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement
      ) {
        return; // 正在输入框里粘贴,交给输入框
      }
      const data = event.clipboardData;
      if (!data) return;

      if (data.files.length > 0) {
        event.preventDefault();
        void filesFromDataTransfer(data).then((files) => {
          if (files.length > 0) {
            actions.sendFiles(files);
            toast(`已投放 ${files.length} 个粘贴的文件`);
          }
        });
        return;
      }
      const text = data.getData("text").trim();
      if (text) {
        event.preventDefault();
        actions.sendText(text);
        toast("文字已发出");
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [actions]);

  const offer = offers[0] ?? null;

  return (
    <div className="flex flex-col gap-4 py-4 sm:gap-5 sm:py-6 lg:grid lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:items-start">
      {/* 主视觉 —— 链路波形 */}
      <section className="glass order-1 rounded-2xl px-5 pt-5 pb-4 lg:col-span-2">
        <div className="flex items-baseline justify-between gap-4">
          <p className="eyebrow">
            {self?.name ?? "本机"}
            <span className="mx-2 text-line">↔</span>
            {peers.length > 0 ? `${peers.length} 台设备` : "等待接入"}
          </p>
          <p className="num text-xs text-faint">房间 {room}</p>
        </div>
        <LinkWave quality={quality} className="mt-1" />
      </section>

      <div className="order-2 flex flex-col gap-4 sm:gap-5">
        <DropPanel onFiles={actions.sendFiles} armed={armed} />
        <TransferList
          transfers={transfers}
          onCancel={cancel}
          onClearFinished={clearFinished}
        />
      </div>

      <div className="order-3 flex flex-col gap-4 sm:gap-5">
        {room && <RoomCodePanel code={room} />}
        <PeerList self={self} peers={peers} states={peerStates} />
        <TextStream
          messages={messages}
          nameOf={nameOf}
          onSend={actions.sendText}
          disabled={peers.length === 0}
        />
      </div>

      <IncomingOfferDialog
        offer={offer}
        senderName={offer ? nameOf(offer.from) : ""}
        onAccept={actions.acceptOffer}
        onReject={actions.rejectOffer}
      />
    </div>
  );
}
