import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  Cloud,
  Ellipsis,
  FlaskConical,
  FolderGit2,
  LogOut,
  MessageSquare,
  Moon,
  Pencil,
  Plus,
  Search,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type { PanelConfig, ThreadSummary } from "@shared/types";
import { cx, dayGroup, formatFullDateTime, formatRelativeTime, isActiveState, isMacPlatform, type DayGroup, type Theme } from "../lib/utils";
import { LogoMark, LogoWordmark } from "./Logo";

interface SidebarProps {
  open: boolean;
  onClose: () => void;
  threads: ThreadSummary[];
  selectedId: string | null;
  loading: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => Promise<boolean>;
  onDelete: (thread: ThreadSummary) => void;
  config: PanelConfig;
  theme: Theme;
  onToggleTheme: () => void;
  onLogout: () => void;
}

const GROUP_ORDER: DayGroup[] = ["Today", "Yesterday", "Previous 7 days", "Older"];

export function Sidebar({
  open,
  onClose,
  threads,
  selectedId,
  loading,
  onSelect,
  onNew,
  onRename,
  onDelete,
  config,
  theme,
  onToggleTheme,
  onLogout,
}: SidebarProps) {
  const [query, setQuery] = useState("");
  const [menuId, setMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const cancelRenameRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const isMac = useMemo(() => isMacPlatform(), []);

  useEffect(() => {
    if (!menuId) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest?.(".session-item.has-menu")) setMenuId(null);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setMenuId(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuId]);

  useEffect(() => {
    if (!renamingId) return;
    const input = renameInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [renamingId]);

  useEffect(() => {
    if (!open) {
      setMenuId(null);
    }
  }, [open]);

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = threads.filter((thread) => {
      if (!needle) return true;
      return (
        thread.title.toLowerCase().includes(needle) ||
        thread.preview.toLowerCase().includes(needle) ||
        (thread.repo || thread.settings.repo).toLowerCase().includes(needle)
      );
    });
    const sorted = [...filtered].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const active = sorted.filter((thread) => Boolean(thread.activeRunId) || isActiveState(thread.lastState));
    const rest = sorted.filter((thread) => !active.includes(thread));

    const result: Array<{ label: string; items: ThreadSummary[] }> = [];
    if (active.length) result.push({ label: "Active", items: active });
    const buckets = new Map<DayGroup, ThreadSummary[]>();
    for (const thread of rest) {
      const group = dayGroup(thread.updatedAt);
      const list = buckets.get(group) ?? [];
      list.push(thread);
      buckets.set(group, list);
    }
    for (const label of GROUP_ORDER) {
      const items = buckets.get(label);
      if (items && items.length) result.push({ label, items });
    }
    return result;
  }, [threads, query]);

  const startRename = (thread: ThreadSummary) => {
    setMenuId(null);
    cancelRenameRef.current = false;
    setRenameValue(thread.title);
    setRenamingId(thread.id);
  };

  const commitRename = async (thread: ThreadSummary) => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      return;
    }
    const next = renameValue.replace(/\s+/gu, " ").trim().slice(0, 80);
    setRenamingId(null);
    if (!next || next === thread.title) return;
    await onRename(thread.id, next);
  };

  const onRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>, thread: ThreadSummary) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      cancelRenameRef.current = true;
      setRenamingId(null);
    }
  };

  const hasThreads = threads.length > 0;

  return (
    <aside className={cx("sidebar", open && "is-open")} aria-label="Sessions">
      <div className="sidebar-head">
        <div className="brand">
          <LogoMark size={30} />
          <LogoWordmark suffix="web" />
        </div>
        <button type="button" className="icon-btn sidebar-close" onClick={onClose} aria-label="Close sidebar">
          <X size={18} />
        </button>
      </div>

      <div className="sidebar-top">
        <button type="button" className="new-session-btn" onClick={onNew} title="Start a new session">
          <span className="new-session-plus">
            <Plus size={16} />
          </span>
          <span className="new-session-label">New session</span>
          <kbd>{isMac ? "⌥N" : "Alt N"}</kbd>
        </button>

        {hasThreads ? (
          <div className="sidebar-search">
            <Search size={14} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search sessions"
              aria-label="Search sessions"
              spellCheck={false}
            />
            {query ? (
              <button type="button" className="search-clear" onClick={() => setQuery("")} aria-label="Clear search">
                <X size={13} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="sidebar-list">
        {loading ? (
          <div className="session-skeletons" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
        ) : !hasThreads ? (
          <div className="sidebar-empty">
            <span className="sidebar-empty-icon">
              <MessageSquare size={18} />
            </span>
            <strong>No sessions yet</strong>
            <p>Describe a task and OpenCode will start a session for you.</p>
          </div>
        ) : groups.length === 0 ? (
          <div className="sidebar-empty">
            <span className="sidebar-empty-icon">
              <Search size={18} />
            </span>
            <strong>No matches</strong>
            <p>No session matches “{query.trim()}”.</p>
          </div>
        ) : (
          groups.map((group) => (
            <section className="session-group" key={group.label}>
              <h2 className="session-group-label">{group.label}</h2>
              {group.items.map((thread) => {
                const selected = selectedId === thread.id;
                const active = Boolean(thread.activeRunId) || isActiveState(thread.lastState);
                const failed = thread.lastState === "failed";
                const cancelled = thread.lastState === "cancelled";
                const renaming = renamingId === thread.id;
                const menuOpen = menuId === thread.id && !renaming;
                return (
                  <div
                    key={thread.id}
                    className={cx(
                      "session-item",
                      selected && "is-active",
                      active && "is-running",
                      menuOpen && "has-menu",
                      renaming && "is-renaming",
                    )}
                  >
                    {renaming ? (
                      <div className="session-rename">
                        <input
                          ref={renameInputRef}
                          value={renameValue}
                          onChange={(event) => setRenameValue(event.target.value)}
                          onBlur={() => void commitRename(thread)}
                          onKeyDown={(event) => onRenameKeyDown(event, thread)}
                          maxLength={80}
                          aria-label="Session title"
                        />
                        <span className="session-rename-hint">Enter to save · Esc to cancel</span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="session-open"
                        onClick={() => {
                          if (menuOpen) {
                            setMenuId(null);
                            return;
                          }
                          onSelect(thread.id);
                        }}
                        title={thread.title}
                      >
                        <span className="session-item-top">
                          {active ? <span className="live-dot" aria-label="Running" /> : null}
                          <span className="session-title">{thread.title}</span>
                          <span className="session-time" title={formatFullDateTime(thread.updatedAt)}>
                            {formatRelativeTime(thread.updatedAt)}
                          </span>
                        </span>
                        <span className="session-preview">{thread.preview || "No messages yet"}</span>
                        <span className="session-foot">
                          <span className="session-repo">
                            <FolderGit2 size={11} />
                            {thread.repo || thread.settings.repo}
                          </span>
                          {thread.runCount > 1 ? <span className="session-count">{thread.runCount} turns</span> : null}
                          {failed ? <span className="session-state is-failed">failed</span> : null}
                          {cancelled ? <span className="session-state is-cancelled">cancelled</span> : null}
                          {active && thread.lastState === "queued" ? <span className="session-state is-queued">queued</span> : null}
                        </span>
                      </button>
                    )}
                    {!renaming ? (
                      <button
                        type="button"
                        className="session-more"
                        onClick={(event) => {
                          event.stopPropagation();
                          setMenuId(menuOpen ? null : thread.id);
                        }}
                        aria-label={`Actions for ${thread.title}`}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                      >
                        <Ellipsis size={15} />
                      </button>
                    ) : null}
                    {menuOpen ? (
                      <div className="session-menu" role="menu" onClick={(event) => event.stopPropagation()}>
                        <button type="button" role="menuitem" onClick={() => startRename(thread)}>
                          <Pencil size={13} />
                          Rename
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="is-danger"
                          onClick={() => {
                            setMenuId(null);
                            onDelete(thread);
                          }}
                        >
                          <Trash2 size={13} />
                          Delete
                        </button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </section>
          ))
        )}
      </div>

      <div className="sidebar-footer">
        <div className={cx("mode-card", config.bridgeMode === "mock" && "is-mock")}>
          <span className="mode-icon">{config.bridgeMode === "github" ? <Cloud size={16} /> : <FlaskConical size={16} />}</span>
          <div className="mode-text">
            <strong>{config.bridgeMode === "github" ? "GitHub Actions" : "Demo mode"}</strong>
            <span title={config.bridgeMode === "github" ? config.hostRepoLabel : "Runs are simulated on this server"}>
              {config.bridgeMode === "github" ? config.hostRepoLabel || "Connected" : "Simulated locally — no Actions runs"}
            </span>
          </div>
        </div>
        <div className="sidebar-footer-row">
          <span className="version-tag">v{config.version}</span>
          <div className="sidebar-footer-actions">
            <button
              type="button"
              className="icon-btn sm"
              onClick={onToggleTheme}
              title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              aria-label="Toggle theme"
            >
              {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <button type="button" className="icon-btn sm" onClick={onLogout} title="Sign out" aria-label="Sign out">
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
