import { Ban, Check, FolderGit2, GitBranch, Hammer, LoaderCircle, Menu, PanelRight, Search, X } from "lucide-react";
import type { RunDetail, RunState, ThreadDetail } from "@shared/types";
import { cx, isMacPlatform, isActiveState } from "../lib/utils";

interface TopBarProps {
  thread: ThreadDetail | null;
  latestRun?: RunDetail;
  connection: "connecting" | "live" | "reconnecting" | "offline";
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onOpenSidebar: () => void;
  onOpenPalette: () => void;
}

const STATE_LABEL: Record<RunState, string> = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

function StateIcon({ state }: { state: RunState }) {
  if (state === "running") return <span className="live-dot" aria-hidden="true" />;
  if (state === "queued") return <LoaderCircle size={13} className="spin" aria-hidden="true" />;
  if (state === "completed") return <Check size={13} aria-hidden="true" />;
  if (state === "failed") return <X size={13} aria-hidden="true" />;
  return <Ban size={12} aria-hidden="true" />;
}

export function TopBar({ thread, latestRun, connection, inspectorOpen, onToggleInspector, onOpenSidebar, onOpenPalette }: TopBarProps) {
  const isMac = isMacPlatform();
  const active = isActiveState(latestRun?.state);
  const showReconnect = Boolean(thread) && (connection === "reconnecting" || connection === "connecting");

  return (
    <header className="topbar">
      <button type="button" className="icon-btn topbar-menu" onClick={onOpenSidebar} aria-label="Open sessions">
        <Menu size={19} />
      </button>

      <div className="topbar-title">
        <h1 title={thread?.title}>{thread ? thread.title : "New session"}</h1>
        {thread ? (
          <div className="topbar-meta">
            <span className="topbar-meta-item">
              <FolderGit2 size={12} />
              {thread.repo || thread.settings.repo}
            </span>
            <span className="topbar-meta-item">
              <GitBranch size={12} />
              {thread.settings.ref}
            </span>
            <span className="topbar-meta-item">
              <Hammer size={12} />
              {thread.settings.agent === "plan" ? "Plan" : "Build"}
            </span>
            {showReconnect ? (
              <span className={cx("topbar-conn", connection === "connecting" && "is-connecting")}>
                <LoaderCircle size={11} className="spin" />
                {connection === "connecting" ? "Connecting" : "Reconnecting"}
              </span>
            ) : thread && connection === "live" ? (
              <span className="topbar-conn is-live">
                <span className="live-dot" />
                Live
              </span>
            ) : null}
          </div>
        ) : (
          <div className="topbar-meta">
            <span className="topbar-meta-item">Describe a task and watch OpenCode work in real time.</span>
          </div>
        )}
      </div>

      <div className="topbar-actions">
        {latestRun ? (
          <span className={cx("state-pill", `is-${latestRun.state}`, active && "is-active")} title={`Latest run: ${STATE_LABEL[latestRun.state]}`}>
            <StateIcon state={latestRun.state} />
            <span className="state-pill-label">{STATE_LABEL[latestRun.state]}</span>
          </span>
        ) : null}
        <button type="button" className="topbar-search" onClick={onOpenPalette} title="Command palette (Ctrl/Cmd+K)" aria-label="Open command palette">
          <Search size={15} />
          <span className="topbar-search-label">Search</span>
          <kbd>{isMac ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        <button
          type="button"
          className={cx("icon-btn", inspectorOpen && "is-active")}
          onClick={onToggleInspector}
          title={inspectorOpen ? "Hide inspector" : "Show inspector"}
          aria-label="Toggle inspector"
          aria-pressed={inspectorOpen}
        >
          <PanelRight size={18} />
        </button>
      </div>
    </header>
  );
}
