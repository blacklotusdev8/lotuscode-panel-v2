import { useEffect, useRef, useState } from "react";
import { ArrowDown, MessagesSquare } from "lucide-react";
import type { ModelInfo, ThreadDetail } from "@shared/types";
import { RunView } from "./RunView";

interface ChatViewProps {
  thread: ThreadDetail;
  models: ModelInfo[];
  onOpenLog: (runId: string) => void;
}

export function ChatView({ thread, models, onOpenLog }: ChatViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const threadIdRef = useRef(thread.id);
  const [showJump, setShowJump] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const switched = threadIdRef.current !== thread.id;
    if (switched) {
      threadIdRef.current = thread.id;
      stickRef.current = true;
      setShowJump(false);
    }
    if (stickRef.current || switched) {
      el.scrollTop = el.scrollHeight;
    }
  }, [thread]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickRef.current = distance < 90;
    setShowJump(distance > 260);
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = true;
    setShowJump(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  return (
    <div className="chat-wrap">
      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="chat-inner">
          {thread.runs.length === 0 ? (
            <div className="chat-empty">
              <MessagesSquare size={20} />
              <span>No messages in this session yet.</span>
            </div>
          ) : (
            thread.runs.map((run, index) => (
              <RunView key={run.id} run={run} models={models} isFirst={index === 0} onOpenLog={onOpenLog} />
            ))
          )}
        </div>
      </div>
      {showJump ? (
        <button type="button" className="jump-bottom" onClick={jumpToLatest}>
          <ArrowDown size={14} />
          Jump to latest
        </button>
      ) : null}
    </div>
  );
}

export function ChatLoading() {
  return (
    <div className="chat-wrap chat-loading" aria-label="Loading session">
      <div className="chat-inner">
        <div className="loading-bubble" />
        <div className="loading-head">
          <span />
        </div>
        <div className="loading-lines">
          <span />
          <span />
          <span />
          <span />
        </div>
      </div>
    </div>
  );
}
