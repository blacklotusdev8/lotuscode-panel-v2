import fs from "node:fs";
import path from "node:path";
import type { RunDetail, RunSettings, RunState, RunSummary, ThreadDetail, ThreadSummary } from "../../shared/types";
import type { OpenCodeEvent } from "../../shared/types";
import type { AppConfig } from "./config";
import { composeContext, extractSessionId, summarizeEvents, type ContextTurn } from "./events";
import { autoTitle, newId, nowIso, previewOf, truncateBytes } from "./util";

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

export class Store {
  private threads = new Map<string, ThreadRecord>();
  private runs = new Map<string, RunRecord>();
  private saveTimers = new Map<string, NodeJS.Timeout>();
  private dirtyRuns = new Set<string>();
  private readonly threadsDir: string;
  private readonly runsDir: string;

  constructor(private readonly config: AppConfig) {
    const dataDir = config.dataDir;
    this.threadsDir = path.join(dataDir, "threads");
    this.runsDir = path.join(dataDir, "runs");
    fs.mkdirSync(this.threadsDir, { recursive: true });
    fs.mkdirSync(this.runsDir, { recursive: true });
    this.loadThreads();
  }

  private loadThreads(): void {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.threadsDir).filter((name) => name.endsWith(".json"));
    } catch {
      return;
    }
    for (const file of files) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.threadsDir, file), "utf8")) as ThreadRecord;
        if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.runIds)) continue;
        if (!parsed.settings || typeof parsed.settings.repo !== "string") continue;
        this.threads.set(parsed.id, parsed);
      } catch (error) {
        console.warn(`[store] skipping unreadable thread file ${file}: ${(error as Error).message}`);
      }
    }
  }

  private writeThread(thread: ThreadRecord): void {
    const file = path.join(this.threadsDir, `${thread.id}.json`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(thread));
    fs.renameSync(tmp, file);
  }

  private writeRun(run: RunRecord): void {
    const file = path.join(this.runsDir, `${run.id}.json`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(run));
    fs.renameSync(tmp, file);
    this.dirtyRuns.delete(run.id);
  }

  private scheduleSaveRun(runId: string): void {
    this.dirtyRuns.add(runId);
    if (this.saveTimers.has(runId)) return;
    const timer = setTimeout(() => {
      this.saveTimers.delete(runId);
      const run = this.runs.get(runId);
      if (!run || !this.dirtyRuns.has(runId)) return;
      try {
        this.writeRun(run);
      } catch (error) {
        console.error(`[store] failed to persist run ${runId}: ${(error as Error).message}`);
      }
    }, 250);
    timer.unref?.();
    this.saveTimers.set(runId, timer);
  }

  flushRun(runId: string): void {
    const timer = this.saveTimers.get(runId);
    if (timer) {
      clearTimeout(timer);
      this.saveTimers.delete(runId);
    }
    const run = this.runs.get(runId);
    if (!run) return;
    try {
      this.writeRun(run);
    } catch (error) {
      console.error(`[store] failed to persist run ${runId}: ${(error as Error).message}`);
    }
  }

  flushAll(): void {
    for (const timer of this.saveTimers.values()) clearTimeout(timer);
    this.saveTimers.clear();
    for (const runId of [...this.dirtyRuns]) {
      const run = this.runs.get(runId);
      if (!run) continue;
      try {
        this.writeRun(run);
      } catch (error) {
        console.error(`[store] failed to persist run ${runId}: ${(error as Error).message}`);
      }
    }
  }

  threadSummary(thread: ThreadRecord, includeRunIds = false): ThreadSummary {
    const summary: ThreadSummary = {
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
    return summary;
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
      const timer = this.saveTimers.get(runId);
      if (timer) clearTimeout(timer);
      this.saveTimers.delete(runId);
      this.dirtyRuns.delete(runId);
      this.runs.delete(runId);
      try {
        fs.rmSync(path.join(this.runsDir, `${runId}.json`), { force: true });
      } catch {
        // best effort
      }
    }
    this.threads.delete(id);
    try {
      fs.rmSync(path.join(this.threadsDir, `${id}.json`), { force: true });
    } catch {
      // best effort
    }
    return thread;
  }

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
    const file = path.join(this.runsDir, `${id}.json`);
    if (!fs.existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as RunRecord;
      if (!parsed || typeof parsed.id !== "string" || parsed.id !== id) return undefined;
      if (!Array.isArray(parsed.events)) parsed.events = [];
      if (typeof parsed.eventBytes !== "number") {
        parsed.eventBytes = parsed.events.reduce((total, event) => total + JSON.stringify(event).length + 1, 0);
      }
      parsed.eventCount = parsed.events.length;
      this.runs.set(id, parsed);
      return parsed;
    } catch (error) {
      console.warn(`[store] failed to read run ${id}: ${(error as Error).message}`);
      return undefined;
    }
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
    for (const event of events) {
      const size = JSON.stringify(event).length + 1;
      if (run.events.length >= this.config.maxRunEvents || (run.eventBytes ?? 0) + size > this.config.maxRunEventBytes) {
        run.eventsTruncated = true;
        continue;
      }
      run.events.push(event);
      added.push(event);
      run.eventBytes = (run.eventBytes ?? 0) + size;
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
      this.scheduleSaveRun(run.id);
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
    this.dirtyRuns.add(run.id);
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
    if (options.immediate) this.flushRun(run.id);
    else this.scheduleSaveRun(run.id);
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
    this.syncThreadFromRun(run, previousState, run.lastHeartbeatAt, previousState === "queued");
    this.scheduleSaveRun(run.id);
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
      if (run.sessionId && !thread.lastRunId) thread.lastRunId = run.id;
      this.writeThread(thread);
    }
    this.flushRun(run.id);
    return run;
  }

  setRunLog(runId: string, log: string): RunRecord | undefined {
    const run = this.getRun(runId);
    if (!run) return undefined;
    run.log = truncateBytes(log, this.config.maxLogBytes);
    run.logAvailable = true;
    this.flushRun(run.id);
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
}
