import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Check, Copy, SendHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCopy } from "@/hooks/use-copy";
import { useReducedMotion } from "@/hooks/use-reduced-motion";
import { cn } from "@/lib/utils";
import type { ChatMessage } from "@/store/ui-store";

/** 判断是不是可点开的链接,是的话渲染成链接 */
function isUrl(body: string): boolean {
  return /^https?:\/\/\S+$/i.test(body.trim());
}

function MessageBubble({
  message,
  senderName,
}: {
  message: ChatMessage;
  senderName: string;
}) {
  const { copied, copy } = useCopy();
  const mine = message.from === "self";

  return (
    <div
      className={cn(
        "group flex flex-col gap-1 rounded-xl px-3 py-2",
        mine ? "bg-neon/8" : "bg-surface-2/70",
      )}
    >
      <div className="flex items-center gap-2">
        <span className="eyebrow shrink-0">{mine ? "本机" : senderName}</span>
        <button
          type="button"
          onClick={() => void copy(message.body)}
          className="ml-auto text-faint opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
          aria-label="复制这段文字"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </button>
      </div>
      {isUrl(message.body) ? (
        <a
          href={message.body}
          target="_blank"
          rel="noreferrer noopener"
          className="text-sm break-all text-neon underline-offset-4 hover:underline"
        >
          {message.body}
        </a>
      ) : (
        <p className="text-sm break-words whitespace-pre-wrap">{message.body}</p>
      )}
    </div>
  );
}

export function TextStream({
  messages,
  nameOf,
  onSend,
  disabled,
  className,
}: {
  messages: ChatMessage[];
  nameOf: (id: string) => string;
  onSend: (body: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [draft, setDraft] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();

  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const submit = (): void => {
    if (!draft.trim() || disabled) return;
    onSend(draft);
    setDraft("");
  };

  return (
    <section className={cn("glass flex flex-col rounded-2xl", className)}>
      <header className="flex items-center justify-between px-5 pt-5 pb-2">
        <p className="eyebrow">文字与链接</p>
      </header>

      {messages.length > 0 && (
        <div
          ref={scroller}
          className="flex max-h-52 flex-col gap-2 overflow-y-auto px-4 py-2"
        >
          <AnimatePresence initial={false}>
            {messages.map((message) => (
              <motion.div
                key={message.id}
                layout={!reduced}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: reduced ? 0 : 0.2 }}
              >
                <MessageBubble
                  message={message}
                  senderName={nameOf(message.from)}
                />
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      )}

      <div className="flex items-center gap-2 p-4 pt-2">
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder="发一段文字或链接"
          disabled={disabled}
          className={cn(
            "h-10 min-w-0 flex-1 rounded-xl border border-line bg-surface-2/60 px-3 text-sm",
            "placeholder:text-faint focus:border-neon focus:outline-none disabled:opacity-50",
          )}
        />
        <Button
          size="icon"
          onClick={submit}
          disabled={disabled || draft.trim().length === 0}
          aria-label="发送"
        >
          <SendHorizontal className="size-4" />
        </Button>
      </div>
    </section>
  );
}
