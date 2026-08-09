import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 整页拖放。
 *
 * 用计数器抵消子元素的 dragenter/dragleave 冒泡,否则鼠标划过任何
 * 子节点都会误判为「拖离」,高亮会疯狂闪烁。
 */

/** 递归展开拖入的目录 */
async function collectEntry(
  entry: FileSystemEntry,
  path: string,
  out: File[],
): Promise<void> {
  if (entry.isFile) {
    const fileEntry = entry as FileSystemFileEntry;
    const file = await new Promise<File | null>((resolve) =>
      fileEntry.file(resolve, () => resolve(null)),
    );
    if (file) {
      Object.defineProperty(file, "webkitRelativePath", {
        value: path ? `${path}/${file.name}` : file.name,
      });
      out.push(file);
    }
    return;
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const nested = path ? `${path}/${entry.name}` : entry.name;
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve) =>
        reader.readEntries(resolve, () => resolve([])),
      );
      if (batch.length === 0) break;
      for (const child of batch) await collectEntry(child, nested, out);
    }
  }
}

export async function filesFromDataTransfer(dt: DataTransfer): Promise<File[]> {
  const items = [...dt.items].filter((item) => item.kind === "file");
  const entries = items
    .map((item) => item.webkitGetAsEntry?.() ?? null)
    .filter((entry): entry is FileSystemEntry => entry !== null);

  if (entries.length === 0) return [...dt.files];

  const out: File[] = [];
  for (const entry of entries) await collectEntry(entry, "", out);
  return out.length > 0 ? out : [...dt.files];
}

export function useWindowFileDrop(onFiles: (files: File[]) => void): boolean {
  const [armed, setArmed] = useState(false);
  const depth = useRef(0);
  const handler = useRef(onFiles);
  handler.current = onFiles;

  const isFileDrag = useCallback((event: DragEvent): boolean => {
    const types = event.dataTransfer?.types;
    return types ? [...types].includes("Files") : false;
  }, []);

  useEffect(() => {
    const onDragEnter = (event: DragEvent): void => {
      if (!isFileDrag(event)) return;
      depth.current += 1;
      setArmed(true);
    };
    const onDragOver = (event: DragEvent): void => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (event: DragEvent): void => {
      if (!isFileDrag(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setArmed(false);
    };
    const onDrop = (event: DragEvent): void => {
      if (!event.dataTransfer) return;
      event.preventDefault();
      depth.current = 0;
      setArmed(false);
      void filesFromDataTransfer(event.dataTransfer).then((files) => {
        if (files.length > 0) handler.current(files);
      });
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [isFileDrag]);

  return armed;
}
