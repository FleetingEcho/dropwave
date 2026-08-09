import { useRef } from "react";
import type { ClipboardEvent, KeyboardEvent } from "react";
import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from "@/core/types";
import { cn } from "@/lib/utils";

/**
 * 6 格分离式房间码输入。
 *
 * 自动大写、自动跳格、退格回跳、整段粘贴。字母表刻意去掉了
 * 0/O/1/I 这类易混字符,所以非法字符直接丢弃而不是报错 ——
 * 用户手抖打了个 O,静默忽略比弹一条提示更省事。
 */

function sanitize(input: string): string {
  return [...input.toUpperCase()]
    .filter((ch) => ROOM_CODE_ALPHABET.includes(ch))
    .join("");
}

export function RoomCodeInput({
  value,
  onChange,
  onComplete,
  disabled,
  invalid,
}: {
  value: string;
  onChange: (next: string) => void;
  onComplete?: (code: string) => void;
  disabled?: boolean;
  invalid?: boolean;
}) {
  const refs = useRef<(HTMLInputElement | null)[]>([]);

  const focusAt = (index: number): void => {
    const target = refs.current[Math.max(0, Math.min(ROOM_CODE_LENGTH - 1, index))];
    target?.focus();
    target?.select();
  };

  const commit = (next: string): void => {
    onChange(next);
    if (next.length === ROOM_CODE_LENGTH) onComplete?.(next);
  };

  const handleInput = (index: number, raw: string): void => {
    const clean = sanitize(raw);
    if (clean.length === 0) return;
    const chars = [...value.padEnd(ROOM_CODE_LENGTH, " ")];
    let cursor = index;
    for (const ch of clean) {
      if (cursor >= ROOM_CODE_LENGTH) break;
      chars[cursor] = ch;
      cursor += 1;
    }
    commit(chars.join("").trimEnd());
    focusAt(cursor);
  };

  const handleKeyDown = (
    index: number,
    event: KeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.key === "Backspace") {
      event.preventDefault();
      const chars = [...value.padEnd(ROOM_CODE_LENGTH, " ")];
      if (chars[index] && chars[index] !== " ") {
        chars[index] = " ";
        commit(chars.join("").trimEnd());
      } else if (index > 0) {
        chars[index - 1] = " ";
        commit(chars.join("").trimEnd());
        focusAt(index - 1);
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      focusAt(index - 1);
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      focusAt(index + 1);
    }
    if (event.key === "Enter" && value.length === ROOM_CODE_LENGTH) {
      onComplete?.(value);
    }
  };

  const handlePaste = (
    index: number,
    event: ClipboardEvent<HTMLInputElement>,
  ): void => {
    event.preventDefault();
    handleInput(index, event.clipboardData.getData("text"));
  };

  return (
    <div
      className="flex gap-1.5 sm:gap-2"
      role="group"
      aria-label={`房间码,共 ${ROOM_CODE_LENGTH} 位`}
    >
      {Array.from({ length: ROOM_CODE_LENGTH }, (_, index) => {
        const char = value[index] ?? "";
        return (
          <input
            key={index}
            ref={(el) => {
              refs.current[index] = el;
            }}
            value={char}
            disabled={disabled}
            inputMode="text"
            autoComplete="one-time-code"
            enterKeyHint="go"
            spellCheck={false}
            maxLength={ROOM_CODE_LENGTH}
            aria-label={`第 ${index + 1} 位`}
            aria-invalid={invalid}
            onChange={(event) => handleInput(index, event.target.value)}
            onKeyDown={(event) => handleKeyDown(index, event)}
            onPaste={(event) => handlePaste(index, event)}
            onFocus={(event) => event.target.select()}
            className={cn(
              "num h-14 w-[2.6rem] rounded-xl border bg-surface-2/70 text-center text-2xl font-medium",
              "border-line text-fg caret-neon transition-colors",
              "focus:border-neon focus:bg-surface-2 focus:outline-none",
              "disabled:opacity-40 sm:h-16 sm:w-13 sm:text-3xl",
              char && "border-neon/45",
              invalid && "border-destructive/70",
            )}
          />
        );
      })}
    </div>
  );
}
