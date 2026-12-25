import type { RunDetail, RunSettings, RunState, RunSummary, ThreadDetail, ThreadSummary } from "./lib/types";
import type { OpenCodeEvent } from "./lib/types";
import type { AppConfig } from "./config";
import { composeContext, extractSessionId, summarizeEvents, type ContextTurn } from "./lib/events";
import { autoTitle, newId, nowIso, previewOf, truncateBytes } from "./lib/util";

export interface ThreadRecord {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  preview: string;
  settings: RunSettings;
  runIds: string[];
  activeRunId?: string;
  lastRunId?: string;
  lastState?: RunState;
  repo?: string;
}

export interface SessionTurn {
  runId: string;
  request: string;
  settings: RunSettings;
  createdAt: string;
}

export interface SessionRecord {
  id: string;
  threadId: string;
  state: "open" | "stopping" | "closed" | "dead";
  createdAt: string;
  updatedAt: string;
  /** Last time the runner proved it was alive (a next-turn poll or a beat). */
  lastSeenAt?: string;
  closedAt?: string;
  reason?: string;
  githubRunId?: string;
  githubRunUrl?: string;
  currentRunId?: string;
  queue: SessionTurn[];
}

export interface RunRecord extends RunSummary {
  events: OpenCodeEvent[];
  report?: string;
  log?: string;
  eventBytes?: number;
}

const ACTIVE_STATES: RunState[] = ["queued", "running"];
const TERMINAL_STATES: RunState[] = ["completed", "failed", "cancelled"];

export function isActiveState(state: RunState | undefined): boolean {
  return state !== undefined && ACTIVE_STATES.includes(state);
}

export function isTerminalState(state: RunState | undefined): boolean {
  return state !== undefined && TERMINAL_STATES.includes(state);
}

/**
 * Durable Object storage instead of JSON files.
 *
 * SQLite-backed DO storage is the free-plan-compatible backend, and it removes the two things the
 * Node store relied on that do not exist on Workers: node:fs and a single long-lived process. State
 * is still cached in memory (the DO is the single instance per panel), and every mutation is written
 * straight through, so an eviction loses nothing.
 */
export class Store {
  private threads = new Map<string, ThreadRecord>();
  private runs = new Map<string, RunRecord>();
  private sessions = new Map<string, SessionRecord>();
  private loaded = false;
  private sql: SqlStorage;

  constructor(
    ctx: DurableObjectState,
    private readonly config: AppConfig,
  ) {
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, json TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, json TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (run_id, seq))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, json TEXT NOT NULL)");
  }

  ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    for (const row of this.sql.exec("SELECT id, json FROM sessions").toArray()) {
      try {
        const parsed = JSON.parse(String(row.json)) as SessionRecord;
        if (parsed && typeof parsed.id === "string" && Array.isArray(parsed.queue)) {
          if (!parsed.lastSeenAt) parsed.lastSeenAt = parsed.updatedAt || parsed.createdAt;
          this.sessions.set(parsed.id, parsed);
        }
      } catch {
        // skip unreadable row
      }
    }
    for (const row of this.sql.exec("SELECT id, json FROM threads").toArray()) {
      try {
        const parsed = JSON.parse(String(row.json)) as ThreadRecord;
        if (parsed && typeof parsed.id === "string" && Array.isArray(parsed.runIds)) this.threads.set(parsed.id, parsed);
      } catch {
        // skip unreadable row
      }
    }
  }

  // ---------- persistence ----------
  private writeThread(thread: ThreadRecord): void {
    this.sql.exec("INSERT OR REPLACE INTO threads (id, json) VALUES (?, ?)", thread.id, JSON.stringify(thread));
  }

  private runRow(run: RunRecord): string {
    const { events: _events, ...rest } = run;
    return JSON.stringify(rest);
  }

  private writeRun(run: RunRecord): void {
    this.sql.exec("INSERT OR REPLACE INTO runs (id, thread_id, json) VALUES (?, ?, ?)", run.id, run.threadId, this.runRow(run));
  }

  private loadRun(id: string): RunRecord | undefined {
    const rows = this.sql.exec("SELECT json FROM runs WHERE id = ?", id).toArray();
    if (!rows.length) return undefined;
    let run: RunRecord;
    try {
      run = JSON.parse(String(rows[0].json)) as RunRecord;
    } catch {
      return undefined;
    }
    if (!run || typeof run.id !== "string" || run.id !== id) return undefined;
    const events: OpenCodeEvent[] = [];
    let bytes = 0;
    for (const row of this.sql.exec("SELECT json FROM events WHERE run_id = ? ORDER BY seq", id).toArray()) {
      try {
        const event = JSON.parse(String(row.json)) as OpenCodeEvent;
        events.push(event);
        bytes += JSON.stringify(event).length + 1;
      } catch {
        // skip
      }
    }
    run.events = events;
    run.eventBytes = bytes;
    run.eventCount = events.length;
    this.runs.set(id, run);
    return run;
  }

  // ---------- threads ----------
  threadSummary(thread: ThreadRecord, includeRunIds = false): ThreadSummary {
    return {
      id: thread.id,
      title: thread.title,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      preview: thread.preview,
      settings: { ...thread.settings },
      runIds: includeRunIds ? [...thread.runIds] : [],
      activeRunId: thread.activeRunId,
      lastRunId: thread.lastRunId,
      lastState: thread.lastState,
      repo: thread.repo || thread.settings.repo,
      runCount: thread.runIds.length,
    };
  }

  listThreads(): ThreadSummary[] {
    return [...this.threads.values()]
      .map((thread) => this.threadSummary(thread))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getThread(id: string): ThreadRecord | undefined {
    return this.threads.get(id);
  }

  createThread(settings: RunSettings, firstMessage: string): ThreadRecord {
    const now = nowIso();
    const thread: ThreadRecord = {
      id: newId("thr"),
      title: autoTitle(firstMessage),
      createdAt: now,
      updatedAt: now,
      preview: previewOf(firstMessage),
      settings: { ...settings },
      runIds: [],
      repo: settings.repo,
    };
    this.threads.set(thread.id, thread);
    this.writeThread(thread);
    return thread;
  }

  renameThread(id: string, title: string): ThreadRecord | undefined {
    const thread = this.threads.get(id);
    if (!thread) return undefined;
    thread.title = title;
    thread.updatedAt = nowIso();
    this.writeThread(thread);
    return thread;
  }

  updateThreadSettings(thread: ThreadRecord, settings: RunSettings, touch = true): void {
    thread.settings = { ...settings };
    thread.repo = settings.repo;
    if (touch) {
      thread.updatedAt = nowIso();
      this.writeThread(thread);
    }
  }

  deleteThread(id: string): ThreadRecord | undefined {
    const thread = this.threads.get(id);
    if (!thread) return undefined;
    for (const runId of thread.runIds) {
      this.runs.delete(runId);
      this.sql.exec("DELETE FROM events WHERE run_id = ?", runId);
      this.sql.exec("DELETE FROM runs WHERE id = ?", runId);
    }
    this.threads.delete(id);
    this.sql.exec("DELETE FROM threads WHERE id = ?", id);
    return thread;
  }

  // ---------- sessions ----------
  createSession(thread: ThreadRecord): SessionRecord {
    const now = nowIso();
    const session: SessionRecord = {
      id: newId("ses"),
      threadId: thread.id,
      state: "open",
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      queue: [],
    };
    this.sessions.set(session.id, session);
    this.writeSession(session);
    return session;
  }

  private writeSession(session: SessionRecord): void {
    this.sql.exec("INSERT OR REPLACE INTO sessions (id, thread_id, json) VALUES (?, ?, ?)", session.id, session.threadId, JSON.stringify(session));
  }

  saveSession(session: SessionRecord): void {
    session.updatedAt = nowIso();
    this.writeSession(session);
  }

  getSession(id: string): SessionRecord | undefined {
    if (!/^ses_[A-Za-z0-9_-]+$/u.test(id)) return undefined;
    return this.sessions.get(id);
  }

  openSessionForThread(threadId: string): SessionRecord | undefined {
    for (const session of this.sessions.values()) {
      // Only a live session takes new turns. "stopping" is a session whose Stop was pressed: its
      // Actions run is being cancelled, so a new message must open a fresh session instead of
      // queueing into a runner that is about to die.
      if (session.threadId === threadId && session.state === "open") return session;
    }
    return undefined;
  }

  listSessions(): SessionRecord[] {
    return [...this.sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // ---------- runs ----------
  createRun(thread: ThreadRecord, request: string, settings: RunSettings): RunRecord {
    const now = nowIso();
    const id = newId("run");
    const run: RunRecord = {
      id,
      threadId: thread.id,
      state: "queued",
      request,
      settings: { ...settings },
      model: settings.model,
      modelMode: settings.modelMode,
      agent: settings.agent,
      repo: settings.repo,
      ref: settings.ref,
      android: settings.android,
      createdAt: now,
      updatedAt: now,
      events: [],
      eventBytes: 0,
      eventCount: 0,
      demo: this.config.bridgeMode === "mock",
    };
    this.runs.set(id, run);
    this.writeRun(run);
    thread.runIds.push(id);
    thread.activeRunId = id;
    thread.lastRunId = id;
    thread.lastState = "queued";
    thread.repo = settings.repo;
    thread.settings = { ...settings };
    thread.updatedAt = now;
    this.writeThread(thread);
    return run;
  }

  getRun(id: string): RunRecord | undefined {
    if (!/^run_[A-Za-z0-9_-]+$/u.test(id)) return undefined;
    const cached = this.runs.get(id);
    if (cached) return cached;
    return this.loadRun(id);
  }

  toRunSummary(run: RunRecord): RunSummary {
    const { events: _events, report: _report, log: _log, eventBytes: _eventBytes, ...summary } = run;
    return { ...summary, settings: { ...summary.settings }, attempts: summary.attempts ? [...summary.attempts] : undefined };
  }

  toRunDetail(run: RunRecord): RunDetail {
    return { ...this.toRunSummary(run), events: run.events, report: run.report };
  }

  getThreadDetail(id: string): ThreadDetail | undefined {
    const thread = this.threads.get(id);
    if (!thread) return undefined;
    const runs: RunDetail[] = [];
    for (const runId of thread.runIds) {
      const run = this.getRun(runId);
      if (run) runs.push(this.toRunDetail(run));
    }
    return { ...this.threadSummary(thread, true), runs };
  }

  appendEvents(runId: string, events: OpenCodeEvent[]): { run?: RunRecord; added: OpenCodeEvent[]; stateChanged: boolean; terminal: boolean } {
    const run = this.getRun(runId);
    if (!run) return { added: [], stateChanged: false, terminal: false };
    if (isTerminalState(run.state)) return { run, added: [], stateChanged: false, terminal: true };

    const now = nowIso();
    const previousState = run.state;
    const added: OpenCodeEvent[] = [];
    let seq = run.events.length;
    for (const event of events) {
      const size = JSON.stringify(event).length + 1;
      if (run.events.length >= this.config.maxRunEvents || (run.eventBytes ?? 0) + size > this.config.maxRunEventBytes) {
        run.eventsTruncated = true;
        continue;
      }
      run.events.push(event);
      added.push(event);
      run.eventBytes = (run.eventBytes ?? 0) + size;
      this.sql.exec("INSERT OR REPLACE INTO events (run_id, seq, json) VALUES (?, ?, ?)", run.id, seq, JSON.stringify(event));
      seq += 1;
    }
    run.eventCount = run.events.length;
    if (added.length > 0) {
      if (!run.sessionId) {
        const sessionId = extractSessionId(added);
        if (sessionId) run.sessionId = sessionId;
      }
      if (run.state === "queued") {
        run.state = "running";
        run.startedAt = run.startedAt || now;
      }
      run.updatedAt = now;
      this.syncThreadFromRun(run, previousState, now);
      this.writeRun(run);
    }
    return { run, added, stateChanged: previousState !== run.state, terminal: false };
  }

  backfillEvents(runId: string, events: OpenCodeEvent[]): OpenCodeEvent[] | null {
    const run = this.getRun(runId);
    if (!run) return null;
    if (events.length <= run.events.length) return null;
    const accepted: OpenCodeEvent[] = [];
    let bytes = 0;
    for (const event of events) {
      const size = JSON.stringify(event).length + 1;
      if (accepted.length >= this.config.maxRunEvents || bytes + size > this.config.maxRunEventBytes) {
        run.eventsTruncated = true;
        break;
      }
      accepted.push(event);
      bytes += size;
    }
    run.events = accepted;
    run.eventBytes = bytes;
    run.eventCount = accepted.length;
    if (!run.sessionId) {
      const sessionId = extractSessionId(accepted);
      if (sessionId) run.sessionId = sessionId;
    }
    this.sql.exec("DELETE FROM events WHERE run_id = ?", run.id);
    let seq = 0;
    for (const event of accepted) {
      this.sql.exec("INSERT OR REPLACE INTO events (run_id, seq, json) VALUES (?, ?, ?)", run.id, seq, JSON.stringify(event));
      seq += 1;
    }
    this.writeRun(run);
    return accepted;
  }

  private syncThreadFromRun(run: RunRecord, previousState: RunState | undefined, now: string, bumpThread = false): void {
    const thread = this.threads.get(run.threadId);
    if (!thread) return;
    let changed = false;
    if (thread.lastRunId === run.id || thread.activeRunId === run.id || thread.lastRunId === undefined) {
      if (thread.lastState !== run.state) {
        thread.lastState = run.state;
        changed = true;
      }
      if (bumpThread) {
        thread.updatedAt = now;
        changed = true;
      }
      if (isTerminalState(run.state) && thread.activeRunId === run.id) {
        delete thread.activeRunId;
        changed = true;
      }
      if (isActiveState(run.state) && thread.activeRunId === undefined) {
        thread.activeRunId = run.id;
        changed = true;
      }
    }
    if (changed) this.writeThread(thread);
  }

  patchRun(
    runId: string,
    patch: Partial<Pick<RunRecord, "state" | "startedAt" | "activeModel" | "githubRunId" | "githubRunUrl" | "cancelRequested" | "lastHeartbeatAt" | "dispatchedAt" | "sessionId" | "eventsTruncated">>,
    options: { immediate?: boolean; notifyThread?: boolean; bumpThread?: boolean } = {},
  ): RunRecord | undefined {
    const run = this.getRun(runId);
    if (!run) return undefined;
    const previousState = run.state;
    Object.assign(run, patch);
    const now = nowIso();
    run.updatedAt = now;
    this.writeRun(run);
    if (options.notifyThread !== false && (previousState !== run.state || options.bumpThread)) {
      this.syncThreadFromRun(run, previousState, now, options.bumpThread === true);
    }
    return run;
  }

  touchHeartbeat(runId: string): RunRecord | undefined {
    const run = this.getRun(runId);
    if (!run || isTerminalState(run.state)) return run;
    const previousState = run.state;
    run.lastHeartbeatAt = nowIso();
    if (run.state === "queued") {
      run.state = "running";
      run.startedAt = run.startedAt || run.lastHeartbeatAt;
    }
    run.updatedAt = run.lastHeartbeatAt;
    this.writeRun(run);
    this.syncThreadFromRun(run, previousState, run.lastHeartbeatAt, previousState === "queued");
    return run;
  }

  finalizeRun(runId: string, patch: Partial<RunRecord>): RunRecord | undefined {
    const run = this.getRun(runId);
    if (!run) return undefined;
    const now = nowIso();
    Object.assign(run, patch);
    if (!run.finishedAt) run.finishedAt = now;
    run.updatedAt = now;
    if (run.state === "queued" || run.state === "running") run.state = "completed";
    const thread = this.threads.get(run.threadId);
    if (thread) {
      if (thread.activeRunId === run.id) delete thread.activeRunId;
      thread.lastRunId = run.id;
      thread.lastState = run.state;
      thread.updatedAt = now;
      this.writeThread(thread);
    }
    this.writeRun(run);
    return run;
  }

  setRunLog(runId: string, log: string): RunRecord | undefined {
    const run = this.getRun(runId);
    if (!run) return undefined;
    run.log = truncateBytes(log, this.config.maxLogBytes);
    run.logAvailable = true;
    this.writeRun(run);
    return run;
  }

  getThreadTurns(threadId: string): ContextTurn[] {
    const thread = this.threads.get(threadId);
    if (!thread) return [];
    const turns: ContextTurn[] = [];
    for (const runId of thread.runIds) {
      const run = this.getRun(runId);
      if (!run || run.state !== "completed") continue;
      const assistant = (run.report || summarizeEvents(run.events).text || "").trim();
      if (!assistant) continue;
      turns.push({ request: run.request, assistant });
    }
    return turns;
  }

  buildContext(threadId: string): string {
    return composeContext(this.getThreadTurns(threadId), this.config.limits.contextBytes);
  }

  flushAll(): void {
    // every mutation is written through; nothing is pending
  }
}
