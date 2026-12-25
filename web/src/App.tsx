import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentName,
  OpenCodeEvent,
  PanelConfig,
  RunDetail,
  RunSettings,
  RunSummary,
  ThreadDetail,
  ThreadSummary,
} from "@shared/types";
import { ApiError, api } from "./api";
import { ChatLoading, ChatView } from "./components/ChatView";
import { CommandPalette } from "./components/CommandPalette";
import { Composer } from "./components/Composer";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { Inspector, type InspectorTab } from "./components/Inspector";
import { LogoMark, LogoWordmark } from "./components/Logo";
import { Login } from "./components/Login";
import { Sidebar } from "./components/Sidebar";
import { TopBar } from "./components/TopBar";
import { Toasts, type ToastItem, type ToastKind } from "./components/Toasts";
import { Welcome } from "./components/Welcome";
import { cx, isActiveState, readStorage, writeStorage, type Theme } from "./lib/utils";

type AuthState = "loading" | "anon" | "authed";
type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";

const THEME_KEY = "oc_theme_v1";
const SETTINGS_KEY = "oc_settings_v1";
const DRAFTS_KEY = "oc_drafts_v1";
const INSPECTOR_KEY = "oc_inspector_v1";
const NEW_DRAFT = "__new__";
const REF_PATTERN = /^[A-Za-z0-9._/-]{1,120}$/u;

function parseHashThreadId(): string | null {
  if (typeof window === "undefined") return null;
  const match = /^#\/s\/(thr_[A-Za-z0-9_-]+)$/u.exec(window.location.hash);
  return match ? match[1] : null;
}

function initialTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // ignore
  }
  return "dark";
}

function initialInspectorOpen(): boolean {
  if (typeof window === "undefined") return false;
  if (window.innerWidth < 1200) return false;
  const stored = readStorage<boolean | null>(INSPECTOR_KEY, null);
  return typeof stored === "boolean" ? stored : true;
}

function loadStoredSettings(cfg: PanelConfig): RunSettings {
  const base: RunSettings = {
    repo: cfg.defaultRepo,
    ref: cfg.defaultRef,
    agent: "build",
    model: cfg.defaultModel,
    modelMode: "auto",
    android: false,
  };
  const stored = readStorage<Partial<RunSettings> | null>(SETTINGS_KEY, null);
  if (!stored || typeof stored !== "object") return base;
  const ref = typeof stored.ref === "string" ? stored.ref.trim() : "";
  return {
    repo: typeof stored.repo === "string" && cfg.repos.includes(stored.repo) ? stored.repo : base.repo,
    ref: ref && REF_PATTERN.test(ref) && !ref.includes("..") ? ref : base.ref,
    agent: stored.agent === "plan" ? "plan" : "build",
    model: typeof stored.model === "string" && cfg.models.some((model) => model.id === stored.model) ? stored.model : base.model,
    modelMode: stored.modelMode === "exact" ? "exact" : "auto",
    android: stored.android === true,
  };
}

function summaryOf(detail: ThreadDetail): ThreadSummary {
  const { runs: _runs, ...summary } = detail;
  return summary;
}

function upsertThread(list: ThreadSummary[], summary: ThreadSummary): ThreadSummary[] {
  const index = list.findIndex((thread) => thread.id === summary.id);
  if (index < 0) return [summary, ...list];
  const next = list.slice();
  next[index] = { ...next[index], ...summary };
  return next;
}

function applyRunEvents(detail: ThreadDetail, runId: string, events: OpenCodeEvent[]): ThreadDetail {
  if (!events.length) return detail;
  let found = false;
  const runs = detail.runs.map((run) => {
    if (run.id !== runId) return run;
    found = true;
    const merged = [...run.events, ...events];
    return { ...run, events: merged, eventCount: Math.max(run.eventCount ?? 0, merged.length) };
  });
  return found ? { ...detail, runs } : detail;
}

function mergeRunIntoDetail(detail: ThreadDetail, summary: RunSummary, report?: string): ThreadDetail {
  const index = detail.runs.findIndex((run) => run.id === summary.id);
  let runs: RunDetail[];
  if (index >= 0) {
    const existing = detail.runs[index];
    runs = detail.runs.slice();
    runs[index] = { ...existing, ...summary, events: existing.events, report: report ?? existing.report };
  } else {
    runs = [...detail.runs, { ...summary, events: [], report }];
  }
  const active = isActiveState(summary.state);
  const touchesLatest = active || detail.lastRunId === summary.id || detail.activeRunId === summary.id || !detail.lastRunId || index < 0;
  return {
    ...detail,
    runs,
    activeRunId: active ? summary.id : detail.activeRunId === summary.id ? undefined : detail.activeRunId,
    lastRunId: touchesLatest ? summary.id : detail.lastRunId,
    lastState: touchesLatest ? summary.state : detail.lastState,
    updatedAt: touchesLatest ? summary.updatedAt : detail.updatedAt,
    settings: touchesLatest ? summary.settings : detail.settings,
    repo: touchesLatest ? summary.repo : detail.repo,
    runIds: detail.runIds.includes(summary.id) ? detail.runIds : [...detail.runIds, summary.id],
  };
}

function mergeThreadSummaryIntoDetail(detail: ThreadDetail, summary: ThreadSummary): ThreadDetail {
  const { runIds: _runIds, ...rest } = summary;
  return { ...detail, ...rest, runIds: detail.runIds };
}

function applyRunToThreadSummary(thread: ThreadSummary, summary: RunSummary): ThreadSummary {
  const active = isActiveState(summary.state);
  const known = thread.lastRunId === summary.id || thread.activeRunId === summary.id;
  const touchesLatest = active || known || !thread.lastRunId;
  return {
    ...thread,
    activeRunId: active ? summary.id : thread.activeRunId === summary.id ? undefined : thread.activeRunId,
    lastRunId: touchesLatest ? summary.id : thread.lastRunId,
    lastState: touchesLatest ? summary.state : thread.lastState,
    updatedAt: touchesLatest ? summary.updatedAt : thread.updatedAt,
    settings: touchesLatest ? summary.settings : thread.settings,
    repo: touchesLatest ? summary.repo : thread.repo,
    runCount: active && !known ? thread.runCount + 1 : thread.runCount,
  };
}

function Splash() {
  return (
    <div className="splash" role="status" aria-label="Loading OpenCode panel">
      <div className="splash-brand">
        <LogoMark size={44} />
        <LogoWordmark />
      </div>
      <div className="splash-bar" aria-hidden="true">
        <span />
      </div>
    </div>
  );
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [auth, setAuth] = useState<AuthState>("loading");
  const [config, setConfig] = useState<PanelConfig | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(() => parseHashThreadId());
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [connection, setConnection] = useState<ConnectionState>("offline");
  const [settings, setSettings] = useState<RunSettings | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => {
    const stored = readStorage<Record<string, string> | null>(DRAFTS_KEY, null);
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  });
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(initialInspectorOpen);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [inspectorRunId, setInspectorRunId] = useState<string | null>(null);
  const [logNonce, setLogNonce] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ThreadSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [composerFocusTick, setComposerFocusTick] = useState(0);

  const sendingRef = useRef(false);
  const deletingRef = useRef(false);
  const inspectorPersistRef = useRef(false);

  // ---------- toasts ----------
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  const pushToast = useCallback((kind: ToastKind, title: string, message?: string) => {
    const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    setToasts((prev) => [...prev.slice(-3), { id, kind, title, message }]);
    window.setTimeout(() => setToasts((prev) => prev.filter((toast) => toast.id !== id)), kind === "error" ? 8000 : 5200);
  }, []);

  const handleApiError = useCallback(
    (error: unknown, title: string) => {
      if (error instanceof ApiError && error.status === 401) {
        setAuth("anon");
        return;
      }
      pushToast("error", title, error instanceof Error ? error.message : "Something went wrong.");
    },
    [pushToast],
  );

  // ---------- theme ----------
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    writeStorage(THEME_KEY, theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0a0a0a" : "#f7f4ef");
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "dark" ? "light" : "dark"));
  }, []);

  // ---------- drafts ----------
  useEffect(() => {
    writeStorage(DRAFTS_KEY, drafts);
  }, [drafts]);

  const setDraftValue = useCallback((key: string, value: string) => {
    setDrafts((prev) => {
      const next = { ...prev };
      if (value) next[key] = value;
      else delete next[key];
      return next;
    });
  }, []);

  // ---------- inspector preference ----------
  useEffect(() => {
    if (!inspectorPersistRef.current) {
      inspectorPersistRef.current = true;
      return;
    }
    writeStorage(INSPECTOR_KEY, inspectorOpen);
  }, [inspectorOpen]);

  const toggleInspector = useCallback(() => {
    setInspectorOpen((value) => !value);
  }, []);

  const closeInspector = useCallback(() => {
    setInspectorOpen(false);
  }, []);

  const openLog = useCallback((runId: string) => {
    setInspectorRunId(runId);
    setInspectorTab("log");
    setInspectorOpen(true);
  }, []);

  // ---------- workspace loading ----------
  const loadWorkspace = useCallback(async () => {
    setThreadsLoading(true);
    setDetail(null);
    try {
      const [cfg, list] = await Promise.all([api.config(), api.threads()]);
      setConfig(cfg);
      setThreads(list.threads);
      setSettings((prev) => prev ?? loadStoredSettings(cfg));
      let initial = parseHashThreadId();
      if (initial && !list.threads.some((thread) => thread.id === initial)) {
        initial = null;
        window.history.replaceState(null, "", "#/");
      }
      setSelectedId(initial);
      setAuth("authed");
    } finally {
      setThreadsLoading(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const status = await api.authStatus();
        if (!alive) return;
        if (!status.authenticated) {
          setAuth("anon");
          setThreadsLoading(false);
          return;
        }
        try {
          await loadWorkspace();
        } catch (error) {
          if (!alive) return;
          setAuth("anon");
          setThreadsLoading(false);
          pushToast("error", "Could not load the panel", error instanceof Error ? error.message : undefined);
        }
      } catch {
        if (alive) {
          setAuth("anon");
          setThreadsLoading(false);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [loadWorkspace, pushToast]);

  const handleAuthenticated = useCallback(async () => {
    setAuth("loading");
    try {
      await loadWorkspace();
    } catch (error) {
      setAuth("anon");
      if (!(error instanceof ApiError && error.status === 401)) {
        pushToast("error", "Could not load the panel", error instanceof Error ? error.message : undefined);
      }
    }
  }, [loadWorkspace, pushToast]);

  // ---------- routing ----------
  useEffect(() => {
    const onHashChange = () => {
      const next = parseHashThreadId();
      setSelectedId((prev) => (prev === next ? prev : next));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const selectThread = useCallback((id: string) => {
    setSidebarOpen(false);
    setPaletteOpen(false);
    setInspectorRunId(null);
    setInspectorTab("overview");
    const target = `#/s/${id}`;
    if (window.location.hash !== target) window.location.hash = target;
    setSelectedId((prev) => (prev === id ? prev : id));
  }, []);

  const newSession = useCallback(() => {
    setSidebarOpen(false);
    setPaletteOpen(false);
    setSelectedId(null);
    setDetail(null);
    setConnection("offline");
    setInspectorRunId(null);
    setInspectorTab("overview");
    if (window.location.hash.startsWith("#/s/")) window.location.hash = "#/";
    setComposerFocusTick((tick) => tick + 1);
  }, []);

  // ---------- keyboard shortcuts ----------
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey && event.key.toLowerCase() === "k") {
        if (auth !== "authed") return;
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && event.code === "KeyN") {
        if (auth !== "authed") return;
        event.preventDefault();
        newSession();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [auth, newSession]);

  // ---------- live stream for the selected session ----------
  useEffect(() => {
    if (auth !== "authed" || !selectedId) {
      setConnection("offline");
      return;
    }

    let disposed = false;
    let validating = false;
    const threadId = selectedId;
    setDetail((prev) => (prev && prev.id === threadId ? prev : null));
    setInspectorRunId(null);
    setInspectorTab("overview");
    setConnection("connecting");

    const es = new EventSource(`/api/threads/${encodeURIComponent(threadId)}/stream`);

    const parse = <T,>(event: Event): T | null => {
      try {
        return JSON.parse((event as MessageEvent).data as string) as T;
      } catch {
        return null;
      }
    };

    const abandon = () => {
      if (disposed) return;
      disposed = true;
      es.close();
      setThreads((prev) => prev.filter((thread) => thread.id !== threadId));
      setDetail(null);
      setSelectedId((prev) => (prev === threadId ? null : prev));
      setConnection("offline");
      if (window.location.hash === `#/s/${threadId}`) window.history.replaceState(null, "", "#/");
    };

    const markMissing = () => {
      if (disposed) return;
      abandon();
      pushToast("error", "Session not found", "It may have been deleted from another tab.");
    };

    es.onopen = () => {
      if (!disposed) setConnection("live");
    };

    es.onerror = () => {
      if (disposed) return;
      setConnection("reconnecting");
      if (validating) return;
      validating = true;
      api
        .thread(threadId)
        .then(() => {
          validating = false;
        })
        .catch((error: unknown) => {
          validating = false;
          if (disposed) return;
          if (error instanceof ApiError && error.status === 401) {
            disposed = true;
            es.close();
            setAuth("anon");
          } else if (error instanceof ApiError && (error.status === 404 || error.status === 400)) {
            markMissing();
          }
        });
    };

    es.addEventListener("snapshot", (event) => {
      if (disposed) return;
      const data = parse<{ thread?: ThreadDetail | null }>(event);
      const thread = data?.thread;
      if (!thread || typeof thread.id !== "string" || !Array.isArray(thread.runs)) {
        markMissing();
        return;
      }
      if (thread.id !== threadId) return;
      setConnection("live");
      setDetail(thread);
      setThreads((prev) => upsertThread(prev, summaryOf(thread)));
    });

    es.addEventListener("events", (event) => {
      if (disposed) return;
      const data = parse<{ runId?: unknown; events?: unknown }>(event);
      if (!data || typeof data.runId !== "string" || !Array.isArray(data.events)) return;
      const runId = data.runId;
      const incoming = data.events as OpenCodeEvent[];
      setDetail((prev) => (prev && prev.id === threadId ? applyRunEvents(prev, runId, incoming) : prev));
    });

    es.addEventListener("events.replace", (event) => {
      if (disposed) return;
      const data = parse<{ runId?: unknown; events?: unknown }>(event);
      if (!data || typeof data.runId !== "string" || !Array.isArray(data.events)) return;
      const runId = data.runId;
      const events = data.events as OpenCodeEvent[];
      setDetail((prev) => {
        if (!prev || prev.id !== threadId) return prev;
        let changed = false;
        const runs = prev.runs.map((run) => {
          if (run.id !== runId) return run;
          changed = true;
          return { ...run, events, eventCount: events.length };
        });
        return changed ? { ...prev, runs } : prev;
      });
    });

    es.addEventListener("run", (event) => {
      if (disposed) return;
      const data = parse<{ run?: RunSummary; report?: unknown }>(event);
      const summary = data?.run;
      if (!data || !summary || typeof summary.id !== "string") return;
      const report = typeof data.report === "string" ? data.report : undefined;
      setThreads((prev) => {
        const existing = prev.find((thread) => thread.id === threadId);
        if (!existing) return prev;
        return upsertThread(prev, applyRunToThreadSummary(existing, summary));
      });
      setDetail((prev) => (prev && prev.id === threadId ? mergeRunIntoDetail(prev, summary, report) : prev));
    });

    es.addEventListener("thread", (event) => {
      if (disposed) return;
      const data = parse<{ thread?: ThreadSummary }>(event);
      const summary = data?.thread;
      if (!summary || typeof summary.id !== "string") return;
      setThreads((prev) => upsertThread(prev, summary));
      setDetail((prev) => (prev && prev.id === summary.id ? mergeThreadSummaryIntoDetail(prev, summary) : prev));
    });

    es.addEventListener("log", () => {
      if (!disposed) setLogNonce((value) => value + 1);
    });

    es.addEventListener("deleted", (event) => {
      if (disposed) return;
      const data = parse<{ threadId?: unknown }>(event);
      if (typeof data?.threadId === "string" && data.threadId !== threadId) return;
      abandon();
    });

    return () => {
      disposed = true;
      es.close();
    };
  }, [auth, selectedId, pushToast]);

  // ---------- actions ----------
  const updateSettings = useCallback((next: RunSettings) => {
    setSettings(next);
    writeStorage(SETTINGS_KEY, next);
  }, []);

  const pickSuggestion = useCallback(
    (prompt: string, agent?: AgentName) => {
      if (agent) {
        setSettings((prev) => {
          if (!prev) return prev;
          const next = { ...prev, agent };
          writeStorage(SETTINGS_KEY, next);
          return next;
        });
      }
      setDrafts((prev) => ({ ...prev, [NEW_DRAFT]: prompt }));
      setComposerFocusTick((tick) => tick + 1);
    },
    [],
  );

  const renameThread = useCallback(
    async (id: string, title: string): Promise<boolean> => {
      try {
        const response = await api.renameThread(id, title);
        setThreads((prev) => upsertThread(prev, response.thread));
        setDetail((prev) => (prev && prev.id === id ? mergeThreadSummaryIntoDetail(prev, response.thread) : prev));
        return true;
      } catch (error) {
        handleApiError(error, "Could not rename the session");
        return false;
      }
    },
    [handleApiError],
  );

  const confirmDelete = async () => {
    if (!deleteTarget || deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    const target = deleteTarget;
    try {
      await api.deleteThread(target.id);
      setThreads((prev) => prev.filter((thread) => thread.id !== target.id));
      if (selectedId === target.id) {
        setSelectedId(null);
        setDetail(null);
        setConnection("offline");
        setInspectorRunId(null);
        setInspectorTab("overview");
        if (window.location.hash === `#/s/${target.id}`) window.history.replaceState(null, "", "#/");
      }
      setDeleteTarget(null);
      pushToast("success", "Session deleted", target.title);
    } catch (error) {
      setDeleteTarget(null);
      handleApiError(error, "Could not delete the session");
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };

  const sendMessage = async () => {
    if (!settings || !config || sendingRef.current) return;
    const draftKey = selectedId ?? NEW_DRAFT;
    const message = (drafts[draftKey] ?? "").trim();
    if (!message) return;

    if (!selectedId) {
      sendingRef.current = true;
      setSending(true);
      try {
        const response = await api.createThread(message, settings);
        const optimistic: ThreadDetail = {
          ...response.thread,
          runs: [response.run],
          runIds: Array.isArray(response.thread.runIds) && response.thread.runIds.length ? response.thread.runIds : [response.run.id],
        };
        setThreads((prev) => upsertThread(prev, response.thread));
        setDetail(optimistic);
        setSelectedId(response.thread.id);
        window.history.replaceState(null, "", `#/s/${response.thread.id}`);
        setSidebarOpen(false);
        setDrafts((prev) => {
          const next = { ...prev };
          delete next[NEW_DRAFT];
          return next;
        });
        if (response.warning) pushToast("warning", "Runner dispatch issue", response.warning);
      } catch (error) {
        handleApiError(error, "Could not start the session");
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
      return;
    }

    const targetId = selectedId;
    if (detail && detail.id === targetId && detail.runs.some((run) => isActiveState(run.state))) {
      pushToast("info", "A run is already in progress", "Wait for it to finish or stop it before sending another message.");
      return;
    }

    sendingRef.current = true;
    setSending(true);
    try {
      const response = await api.sendMessage(targetId, message, settings);
      setThreads((prev) => upsertThread(prev, response.thread));
      setDetail((prev) => {
        if (!prev || prev.id !== targetId) return prev;
        const withRun = mergeRunIntoDetail(prev, response.run, response.run.report);
        const withSummary = mergeThreadSummaryIntoDetail(withRun, response.thread);
        return {
          ...withSummary,
          runIds: withSummary.runIds.includes(response.run.id) ? withSummary.runIds : [...withSummary.runIds, response.run.id],
        };
      });
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      if (response.warning) pushToast("warning", "Runner dispatch issue", response.warning);
    } catch (error) {
      handleApiError(error, "Could not send the message");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const cancelRun = async () => {
    if (!detail || cancelling) return;
    const active = [...detail.runs].reverse().find((run) => isActiveState(run.state));
    if (!active) return;
    setCancelling(true);
    try {
      const response = await api.cancelRun(active.id);
      if (response.queued) {
        pushToast("info", "Cancellation requested", "The runner will be cancelled as soon as it checks in with the panel.");
      } else if (response.alreadyFinished) {
        pushToast("info", "Run already finished");
      }
    } catch (error) {
      handleApiError(error, "Could not stop the run");
    } finally {
      setCancelling(false);
    }
  };

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Even if the request fails, clear the local session UI.
    }
    setAuth("anon");
    setConfig(null);
    setThreads([]);
    setThreadsLoading(false);
    setDetail(null);
    setSelectedId(null);
    setConnection("offline");
    setSidebarOpen(false);
    setPaletteOpen(false);
    setDeleteTarget(null);
    setInspectorRunId(null);
    setInspectorTab("overview");
    setToasts([]);
    window.history.replaceState(null, "", "#/");
  }, []);

  // ---------- renders ----------
  const toastsNode = <Toasts toasts={toasts} onDismiss={dismissToast} />;

  if (auth === "loading") {
    return (
      <>
        <Splash />
        {toastsNode}
      </>
    );
  }

  if (auth === "anon") {
    return (
      <>
        <Login onAuthenticated={() => void handleAuthenticated()} />
        {toastsNode}
      </>
    );
  }

  if (!config || !settings) {
    return (
      <>
        <Splash />
        {toastsNode}
      </>
    );
  }

  const activeDetail = detail && detail.id === selectedId ? detail : null;
  const latestRun = activeDetail?.runs[activeDetail.runs.length - 1];
  const activeRun = activeDetail ? [...activeDetail.runs].reverse().find((run) => isActiveState(run.state)) : undefined;
  const draftKey = selectedId ?? NEW_DRAFT;
  const draftValue = drafts[draftKey] ?? "";

  const composer = (
    <Composer
      value={draftValue}
      onChange={(value) => setDraftValue(draftKey, value)}
      onSend={() => void sendMessage()}
      onCancel={() => void cancelRun()}
      settings={settings}
      onSettingsChange={updateSettings}
      config={config}
      activeRun={activeRun}
      sending={sending}
      cancelling={cancelling}
      variant={activeDetail ? "chat" : "welcome"}
      focusTick={composerFocusTick}
    />
  );

  return (
    <div className={cx("app-shell", sidebarOpen && "sidebar-open")}>
      <Sidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        threads={threads}
        selectedId={selectedId}
        loading={threadsLoading}
        onSelect={selectThread}
        onNew={newSession}
        onRename={renameThread}
        onDelete={setDeleteTarget}
        config={config}
        theme={theme}
        onToggleTheme={toggleTheme}
        onLogout={() => void logout()}
      />
      {sidebarOpen ? <div className="scrim sidebar-scrim" onClick={() => setSidebarOpen(false)} aria-hidden="true" /> : null}

      <div className="main-col">
        <TopBar
          thread={activeDetail}
          latestRun={latestRun}
          connection={connection}
          inspectorOpen={inspectorOpen}
          onToggleInspector={toggleInspector}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
        />

        <div className="content-row">
          <div className="chat-col">
            {activeDetail ? (
              <>
                <ChatView thread={activeDetail} models={config.models} onOpenLog={openLog} />
                <div className="composer-dock">
                  <div className="composer-wrap">{composer}</div>
                </div>
              </>
            ) : selectedId ? (
              <ChatLoading />
            ) : (
              <Welcome config={config} composer={composer} onPickSuggestion={pickSuggestion} />
            )}
          </div>

          <Inspector
            open={inspectorOpen}
            onClose={closeInspector}
            thread={activeDetail}
            config={config}
            tab={inspectorTab}
            onTabChange={setInspectorTab}
            selectedRunId={inspectorRunId}
            onSelectRun={setInspectorRunId}
            logNonce={logNonce}
            onToast={pushToast}
          />
          {inspectorOpen ? <div className="scrim inspector-scrim" onClick={closeInspector} aria-hidden="true" /> : null}
        </div>
      </div>

      {paletteOpen ? (
        <CommandPalette
          threads={threads}
          theme={theme}
          inspectorOpen={inspectorOpen}
          onClose={() => setPaletteOpen(false)}
          onNewSession={newSession}
          onSelectThread={selectThread}
          onToggleTheme={toggleTheme}
          onToggleInspector={toggleInspector}
          onLogout={() => void logout()}
        />
      ) : null}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete this session?"
        description={deleteTarget ? `“${deleteTarget.title}” and its ${deleteTarget.runCount || 1} run(s) will be removed from the panel. This cannot be undone.` : undefined}
        confirmLabel="Delete session"
        busy={deleting}
        danger
        onConfirm={() => void confirmDelete()}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
      />

      {toastsNode}
    </div>
  );
}
