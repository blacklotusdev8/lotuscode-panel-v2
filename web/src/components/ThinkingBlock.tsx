import { useEffect, useRef, useState } from "react";
import { ChevronDown, Sparkles } from "lucide-react";
import type { ReasoningBlock } from "../lib/events";
import { cx, formatThoughtDuration } from "../lib/utils";

interface ThinkingBlockProps {
  block: ReasoningBlock;
  streaming: boolean;
}

export function ThinkingBlock({ block, streaming }: ThinkingBlockProps) {
  const [open, setOpen] = useState(streaming);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOpen(streaming);
  }, [streaming]);

  useEffect(() => {
    if (open && streaming && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [block.text, open, streaming]);

  const duration =
    block.startedAt !== undefined && block.endedAt !== undefined ? block.endedAt - block.startedAt : undefined;
  const durationText = formatThoughtDuration(duration);
  const preview = block.text.replace(/\s+/gu, " ").trim().slice(0, 130);

  return (
    <div className={cx("thinking", streaming && "is-streaming", open && "is-open")}>
      <button
        type="button"
        className="thinking-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className="thinking-icon">
          <Sparkles size={13} />
        </span>
        <span className="thinking-label">
          {streaming ? "Thinking" : "Thought"}
          {streaming ? (
            <span className="thinking-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          ) : null}
        </span>
        {!open && preview ? <span className="thinking-preview">{preview}</span> : null}
        {!streaming && durationText ? <span className="thinking-duration">{durationText}</span> : null}
        <ChevronDown size={15} className="thinking-chevron" />
      </button>
      {open ? (
        <div className="thinking-body" ref={bodyRef} dir="auto">
          {block.text}
          {streaming ? <span className="stream-caret" aria-hidden="true" /> : null}
        </div>
      ) : null}
    </div>
  );
}
