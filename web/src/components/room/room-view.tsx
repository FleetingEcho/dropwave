import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { useShallow } from "zustand/react/shallow";
import { DirectTroubleNotice } from "@/components/room/direct-trouble-notice";
import { DropPanel } from "@/components/room/drop-panel";
import { IncomingOfferDialog } from "@/components/room/incoming-offer-dialog";
import { LinkWave, type WaveQuality } from "@/components/room/link-wave";
import { ModeSwitch } from "@/components/room/mode-switch";
import { PeerList } from "@/components/room/peer-list";
import { RelayFileList } from "@/components/room/relay-file-list";
import { RoomCodePanel } from "@/components/room/room-code-panel";
import { TextStream } from "@/components/room/text-stream";
import { TransferList } from "@/components/room/transfer-list";
import { useEngine } from "@/lib/engine-context";
import { progressBus } from "@/lib/progress-bus";
import { useRoomActions } from "@/hooks/use-room-actions";
import { useUiStore } from "@/store/ui-store";
import { filesFromDataTransfer } from "@/hooks/use-file-drop";

/**
 * 非安全上下文里 WebRTC 直接不可用,直连模式必然白等。
 * `?insecure=1` 是预览用的开关,便于在 localhost 上验收这条提示。
 */
function isInsecureContext(): boolean {
  if (typeof window === "undefined") return false;
  if (new URLSearchParams(window.location.search).get("insecure") === "1") {
    return true;
  }
  return !window.isSecureContext;
}

export function RoomView({ armed }: { armed: boolean }) {
  const engine = useEngine();
  const actions = useRoomActions();

  const {
    room,
    self,
    peers,
    peerStates,
    transfers,
    offers,
    messages,
    mode,
    relayFiles,
    uploads,
  } = useUiStore(
    useShallow((s) => ({
      room: s.room,
      self: s.self,
      peers: s.peers,
      peerStates: s.peerStates,
      transfers: s.transfers,
      offers: s.offers,
      messages: s.messages,
      mode: s.mode,
      relayFiles: s.relayFiles,
      uploads: s.uploads,
    })),
  );
  const relay = mode === "relay";

  const quality: WaveQuality = useMemo(() => {
    if (relay) return "upload";
    if (peers.length === 0) return "waiting";
    const anyRelayed = peers.some((p) => peerStates[p.id] === "relayed");
    return anyRelayed ? "relayed" : "direct";
  }, [relay, peers, peerStates]);

  // 直连打不通的设备 —— 引导切上传模式的依据
  const failedPeers = useMemo(
    () => peers.filter((p) => peerStates[p.id] === "failed").map((p) => p.name),
    [peers, peerStates],
  );

  const [insecure] = useState(isInsecureContext);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const trouble: "insecure" | "failed" | null =
    relay || noticeDismissed
      ? null
      : failedPeers.length > 0
        ? "failed"
        : insecure
          ? "insecure"
          : null;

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

  // 已结束的条目从列表移除。progressBus 是 React 之外的 Map,store 里删掉
  // 条目并不会连带回收它的快照 —— 不显式 clear 就会一直留着,
  // 而 totalBps() 会遍历所有快照,残留项虽然过期不计速率,但白占内存。
  const dismiss = useCallback((batchId: string) => {
    progressBus.clear(batchId);
    useUiStore.getState().removeTransfer(batchId);
  }, []);

  const clearFinished = useCallback(() => {
    const store = useUiStore.getState();
    for (const t of store.transfers) {
      if (t.status === "done" || t.status === "failed") {
        progressBus.clear(t.batchId);
      }
    }
    store.clearFinished();
  }, []);

  // 回到直连模式时重新武装提示:上一次的「继续用直连」不该永久生效
  useEffect(() => {
    if (relay) setNoticeDismissed(false);
  }, [relay]);

  const switchToRelay = useCallback(() => {
    setNoticeDismissed(true);
    actions.setMode("relay");
  }, [actions]);

  // 当前模式决定文件的去向:直连 = 推给 peer,上传 = 传服务器
  const acceptFiles = useCallback(
    (files: File[]) => {
      if (relay) actions.uploadFiles(files);
      else actions.sendFiles(files);
    },
    [relay, actions],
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
            acceptFiles(files);
            toast(
              relay
                ? `已开始上传 ${files.length} 个粘贴的文件`
                : `已投放 ${files.length} 个粘贴的文件`,
            );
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
  }, [acceptFiles, actions, relay]);

  const offer = offers[0] ?? null;

  return (
    <div className="flex flex-col gap-4 py-4 sm:gap-5 sm:py-6 lg:grid lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:items-start">
      {/* 主视觉 —— 链路波形 */}
      <section className="glass order-1 rounded-2xl px-5 pt-5 pb-4 lg:col-span-2">
        <div className="flex items-baseline justify-between gap-4">
          <p className="eyebrow">
            {self?.name ?? "本机"}
            <span className="mx-2 text-line">{relay ? "→ 服务器 →" : "↔"}</span>
            {peers.length > 0 ? `${peers.length} 台设备` : "等待接入"}
          </p>
          <p className="num text-xs text-faint">房间 {room}</p>
        </div>
        <LinkWave quality={quality} className="mt-1" />
      </section>

      {/* 模式切换 —— 房间级,放在最显眼的位置 */}
      <ModeSwitch
        mode={mode}
        onChange={actions.setMode}
        className="order-2 lg:col-span-2"
      />

      {trouble && (
        <DirectTroubleNotice
          kind={trouble}
          peerNames={failedPeers}
          onSwitch={switchToRelay}
          onDismiss={() => setNoticeDismissed(true)}
          className="order-3 lg:col-span-2"
        />
      )}

      <div className="order-4 flex flex-col gap-4 sm:gap-5">
        <DropPanel
          onFiles={acceptFiles}
          armed={armed}
          tone={relay ? "active" : "neon"}
          title={relay ? "把文件拖进来上传" : undefined}
          hint={
            relay
              ? "文件会先明文存到服务器,房间里所有设备都能下载。"
              : undefined
          }
        />
        {relay ? (
          <RelayFileList
            files={relayFiles}
            uploads={uploads}
            selfId={self?.id ?? null}
            nameOf={nameOf}
            downloadUrl={actions.downloadUrl}
            onCancelUpload={actions.cancelUpload}
            onDismissUpload={actions.dismissUpload}
            onRemoveFile={actions.removeRelayFile}
          />
        ) : (
          <TransferList
            transfers={transfers}
            onCancel={cancel}
            onDismiss={dismiss}
            onClearFinished={clearFinished}
          />
        )}
      </div>

      <div className="order-5 flex flex-col gap-4 sm:gap-5">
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
