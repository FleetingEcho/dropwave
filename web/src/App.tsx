import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AppShell } from "@/components/app-shell";
import { WaveMark, Wordmark } from "@/components/common/brand";
import { LandingView } from "@/components/landing/landing-view";
import { RoomView } from "@/components/room/room-view";
import { IncomingOfferDialog } from "@/components/room/incoming-offer-dialog";
import { useEngineBridge } from "@/hooks/use-engine-bridge";
import { useWindowFileDrop } from "@/hooks/use-file-drop";
import { useMockDemo } from "@/hooks/use-mock-demo";
import { useRoomActions } from "@/hooks/use-room-actions";
import { EngineProvider } from "@/lib/engine-context";
import { useUiStore } from "@/store/ui-store";

/** 顶栏左侧品牌区 */
function Rail() {
  return (
    <div className="flex items-center gap-2.5">
      <WaveMark className="size-6" />
      <Wordmark />
    </div>
  );
}

/**
 * 房间内容。必须在 EngineProvider 内部,因为下面几个 hook 都依赖引擎。
 */
function Workspace() {
  // 引擎事件 → store 的唯一桥接点
  useEngineBridge();
  // 仅在假引擎下注入演示数据,真引擎下是空操作
  useMockDemo();

  const actions = useRoomActions();
  const phase = useUiStore((s) => s.phase);
  const inRoom = phase === "room";

  // 同一时刻只弹最早的一个接收请求,避免多个 peer 同时发时对话框打架
  const offer = useUiStore((s) => s.offers[0] ?? null);
  const senderName = useUiStore(
    (s) =>
      s.peers.find((p) => p.id === s.offers[0]?.from)?.name ?? "对方设备",
  );

  // 整页拖拽:只有进了房间才接管,落地页拖文件没有意义
  const armed = useWindowFileDrop((files) => {
    if (inRoom) actions.sendFiles(files);
  });

  return (
    <AppShell rail={<Rail />} armed={inRoom && armed}>
      {inRoom ? <RoomView armed={armed} /> : <LandingView />}
      <IncomingOfferDialog
        offer={offer}
        senderName={senderName}
        onAccept={actions.acceptOffer}
        onReject={actions.rejectOffer}
      />
      <Toaster position="bottom-center" />
    </AppShell>
  );
}

export function App() {
  // TooltipProvider 必须包在最外层:连接状态徽章等组件都用了 Tooltip,
  // 缺了它会在 peer 加入的那一刻抛错并卸载整棵树,连带把引擎也 destroy 掉。
  return (
    <TooltipProvider delayDuration={200}>
      <EngineProvider>
        <Workspace />
      </EngineProvider>
    </TooltipProvider>
  );
}
