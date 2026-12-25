import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  CornerDownLeft,
  LogOut,
  MessageSquare,
  Moon,
  PanelRight,
  Plus,
  Search,
  Sun,
} from "lucide-react";
import type { ThreadSummary } from "@shared/types";
import { cx, type Theme } from "../lib/utils";

interface CommandPaletteProps {
  threads: ThreadSummary[];
  theme: Theme;
  inspectorOpen: boolean;
  onClose: () => void;
  onNewSession: () => void;
  onSelectThread: (id: string) => void;
  onToggleTheme: () => void;
  onToggleInspector: () => void;
  onLogout: () => void;
}

interface PaletteItem {
  id: string;
  group: "Actions" | "Sessions";
  label: string;
  hint?: string;
  keywords?: string;
  icon: ReactNode;
  run: () => void;
}

export function CommandPalette({
  threads,
  theme,
  inspectorOpen,
  onClose,
  onNewSession,
  onSelectThread,
  onToggleTheme,
  onToggleInspector,
  onLogout,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setActive(0);
  }, [query]);

  const items = useMemo<PaletteItem[]>(() => {
    const actions: PaletteItem[] = [
      {
        id: "action:new",
        group: "Actions",
        label: "New session",
        hint: "Start a fresh conversation",
        keywords: "create chat start",
        icon: <Plus size={15} />,
        run: onNewSession,
      },
      {
        id: "action:theme",
        group: "Actions",
        label: theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
        hint: "Appearance",
        keywords: "theme dark light appearance color",
        icon: theme === "dark" ? <Sun size={15} /> : <Moon size={15} />,
        run: onToggleTheme,
      },
      {
        id: "action:inspector",
        group: "Actions",
        label: inspectorOpen ? "Hide inspector" : "Show inspector",
        hint: "Run details, usage and raw log",
        keywords: "panel details log sidebar overview",
        icon: <PanelRight size={15} />,
        run: onToggleInspector,
      },
    ];
    const sessions: PaletteItem[] = [...threads]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((thread) => ({
        id: `session:${thread.id}`,
        group: "Sessions" as const,
        label: thread.title,
        hint: `${thread.repo || thread.settings.repo} · ${thread.preview || "No messages yet"}`,
        keywords: `${thread.preview} ${thread.repo || thread.settings.repo} ${thread.settings.ref}`,
        icon: <MessageSquare size={15} />,
        run: () => onSelectThread(thread.id),
      }));
    const logout: PaletteItem = {
      id: "action:logout",
      group: "Actions",
      label: "Sign out",
      hint: "Lock this panel on this device",
      keywords: "logout lock exit",
      icon: <LogOut size={15} />,
      run: onLogout,
    };
    return [...actions, ...sessions, logout];
  }, [threads, theme, inspectorOpen, onNewSession, onSelectThread, onToggleTheme, onToggleInspector, onLogout]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return items.slice(0, 30);
    const words = needle.split(/\s+/u).filter(Boolean);
    return items
      .filter((item) => {
        const haystack = `${item.label} ${item.hint ?? ""} ${item.keywords ?? ""}`.toLowerCase();
        return words.every((word) => haystack.includes(word));
      })
      .slice(0, 30);
  }, [items, query]);

  useEffect(() => {
    if (active >= filtered.length) setActive(0);
  }, [filtered.length, active]);

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    node?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const execute = (item: PaletteItem) => {
    onClose();
    item.run();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => (filtered.length ? (index + 1) % filtered.length : 0));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => (filtered.length ? (index - 1 + filtered.length) % filtered.length : 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = filtered[active];
      if (item) execute(item);
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  };

  let lastGroup: PaletteItem["group"] | null = null;

  return (
    <div
      className="palette-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="palette-input-row">
          <Search size={17} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search sessions and commands…"
            aria-label="Search commands and sessions"
            aria-controls="palette-list"
            aria-activedescendant={filtered[active] ? `palette-item-${active}` : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          <kbd>Esc</kbd>
        </div>

        <div className="palette-list" id="palette-list" role="listbox" ref={listRef}>
          {filtered.length === 0 ? (
            <div className="palette-empty">
              <Search size={18} />
              <span>No sessions or commands match “{query.trim()}”</span>
            </div>
          ) : (
            filtered.map((item, index) => {
              const showGroup = item.group !== lastGroup;
              lastGroup = item.group;
              return (
                <div key={item.id}>
                  {showGroup ? <div className="palette-group">{item.group}</div> : null}
                  <button
                    type="button"
                    id={`palette-item-${index}`}
                    data-idx={index}
                    role="option"
                    aria-selected={index === active}
                    className={cx("palette-item", index === active && "is-active")}
                    onMouseMove={() => {
                      if (index !== active) setActive(index);
                    }}
                    onClick={() => execute(item)}
                  >
                    <span className="palette-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                    <span className="palette-text">
                      <span className="palette-label">{item.label}</span>
                      {item.hint ? <span className="palette-hint">{item.hint}</span> : null}
                    </span>
                    {index === active ? <CornerDownLeft size={13} className="palette-enter" aria-hidden="true" /> : null}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="palette-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> navigate
          </span>
          <span>
            <kbd>Enter</kbd> select
          </span>
          <span>
            <kbd>Esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
