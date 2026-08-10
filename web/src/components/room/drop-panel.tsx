import { useRef } from "react";
import { FolderUp, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * 投放区。整页都能接住拖拽(见 useWindowFileDrop),这里是可点击的落点,
 * 也负责移动端唯一可行的入口:点击选文件。
 */
export function DropPanel({
  onFiles,
  armed,
  disabled,
  tone = "neon",
  title,
  hint,
  className,
}: {
  onFiles: (files: File[]) => void;
  /** 正在拖拽悬停 */
  armed: boolean;
  disabled?: boolean;
  /** 上传模式用洋红,暗示「这条路径不一样」 */
  tone?: "neon" | "active";
  /** 覆盖默认标题(上传模式下语义不同) */
  title?: string;
  hint?: string;
  className?: string;
}) {
  const relay = tone === "active";
  const fileInput = useRef<HTMLInputElement>(null);
  const dirInput = useRef<HTMLInputElement>(null);

  const pick = (input: HTMLInputElement | null): void => {
    input?.click();
  };

  const handleChange = (input: HTMLInputElement | null): void => {
    if (!input?.files) return;
    const files = [...input.files];
    input.value = "";
    if (files.length > 0) onFiles(files);
  };

  return (
    <section
      className={cn(
        "glass relative flex flex-col items-center gap-4 rounded-2xl border-dashed px-6 py-8 text-center transition-colors sm:py-10",
        armed && (relay ? "border-active/70 bg-active/5" : "border-neon/70 bg-neon/5"),
        disabled && "opacity-60",
        className,
      )}
    >
      <span
        className={cn(
          "grid size-11 place-items-center rounded-xl bg-surface-2 text-fg-muted transition-colors",
          armed && (relay ? "bg-active/15 text-active" : "bg-neon/15 text-neon"),
        )}
      >
        <Upload className="size-5" aria-hidden />
      </span>

      <div>
        <p className="text-[15px] font-medium">
          {armed
            ? relay
              ? "松手就开始上传"
              : "松手就开始传"
            : (title ?? "把文件拖到页面上")}
        </p>
        <p className="mt-1 text-[13px] text-fg-muted">
          {hint ?? "房间里所有设备会同时收到。也可以直接粘贴文件或文字。"}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button
          variant="secondary"
          onClick={() => pick(fileInput.current)}
          disabled={disabled}
        >
          <Upload className="size-4" />
          选择文件
        </Button>
        <Button
          variant="ghost"
          onClick={() => pick(dirInput.current)}
          disabled={disabled}
          className="text-fg-muted"
        >
          <FolderUp className="size-4" />
          选择文件夹
        </Button>
      </div>

      <input
        ref={fileInput}
        type="file"
        multiple
        className="sr-only"
        tabIndex={-1}
        onChange={() => handleChange(fileInput.current)}
      />
      <input
        ref={dirInput}
        type="file"
        multiple
        // @ts-expect-error 目录选择是非标准属性,但三大内核都支持
        webkitdirectory=""
        directory=""
        className="sr-only"
        tabIndex={-1}
        onChange={() => handleChange(dirInput.current)}
      />
    </section>
  );
}
