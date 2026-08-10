import { useEffect, useRef } from "react";
import { useIsMockEngine } from "@/lib/engine-context";
import { useUiStore } from "@/store/ui-store";
import { useRoomActions } from "@/hooks/use-room-actions";

/**
 * 仅假引擎生效:房间里出现设备后自动发一批文件,
 * 让「传输中」的界面在预览时可见。真引擎下这个 hook 什么都不做。
 *
 * 上传模式同理:房间切到 relay 后自动上传两个文件(一大一小),
 * 好让「上传中 + 已完成」两种状态同时出现在界面上。
 */
function fakeFile(name: string, size: number, mime: string): File {
  const block = new Uint8Array(Math.min(size, 1024 * 1024));
  const blocks: BlobPart[] = [];
  let remaining = size;
  while (remaining > 0) {
    const take = Math.min(remaining, block.length);
    blocks.push(take === block.length ? block : block.subarray(0, take));
    remaining -= take;
  }
  return new File(blocks, name, { type: mime, lastModified: Date.now() });
}

export function useMockDemo(): void {
  const isMock = useIsMockEngine();
  const { sendFiles, uploadFiles } = useRoomActions();
  const sent = useRef(false);
  const uploaded = useRef(false);

  useEffect(() => {
    if (!isMock) return;
    return useUiStore.subscribe((state) => {
      if (state.phase !== "room") return;

      if (state.mode === "relay") {
        if (uploaded.current) return;
        uploaded.current = true;
        window.setTimeout(() => {
          uploadFiles([
            fakeFile("排期表-终稿.xlsx", 320 * 1024, "application/vnd.ms-excel"),
            fakeFile("发布会主画面.mov", 90 * 1024 * 1024, "video/quicktime"),
          ]);
        }, 900);
        return;
      }

      if (sent.current || state.peers.length === 0) return;
      sent.current = true;
      window.setTimeout(() => {
        // 期间可能已经切到上传模式了,那就别再推 P2P 批次
        if (useUiStore.getState().mode !== "direct") return;
        sendFiles([
          fakeFile("主视觉-横版.psd", 38 * 1024 * 1024, "image/vnd.adobe.photoshop"),
          fakeFile("现场剪辑-v3.mp4", 12 * 1024 * 1024, "video/mp4"),
          fakeFile("字体授权.pdf", 420 * 1024, "application/pdf"),
        ]);
      }, 1200);
    });
  }, [isMock, sendFiles, uploadFiles]);
}
