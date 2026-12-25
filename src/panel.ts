import type { RunSettings, RunState } from "./lib/types";
import { LoginLimiter, SESSION_COOKIE, createSessionToken, verifySessionToken } from "./lib/auth";
import { defaultSettings, loadConfig, normalizeSettings, publicConfig, resolveModels, type AppConfig, type Env } from "./config";
import {
  describeFailure,
  eventsFromTranscript,
  normalizeInboundEvents,
  parseAttempts,
  summarizeEvents,
} from "./lib/events";
import { BridgeError, GitHubBridge, type Bridge, type DispatchRequest } from "./github";
import { Hub } from "./hub";
import { Store, isActiveState, isTerminalState, type RunRecord, type SessionRecord, type ThreadRecord } from "./store";
import {
  HttpError,
  asNumber,
  asString,
  byteLength,
  isRecord,
  nowIso,
  parseCookies,
  safeEqual,
  sanitizeHttpUrl,
  truncateBytes,
} from "./lib/util";

const JSON_LIMIT_BYTES = 2 * 1024 * 1024;

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function errorJson(error: unknown): Response {
  if (error instanceof HttpError) {
    return json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
  }
  const message = error instanceof Error ? error.message : "Internal server error.";
  console.error(`[panel] ${message}`);
  return json({ error: "Internal server error.", code: "INTERNAL" }, 500);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get("content-length") || "0");
  if (length && length > JSON_LIMIT_BYTES) throw new HttpError(413, "Request body is too large.", "BODY_TOO_LARGE");
  const text = await request.text();
  if (!text) return {};
  if (byteLength(text) > JSON_LIMIT_BYTES) throw new HttpError(413, "Request body is too large.", "BODY_TOO_LARGE");
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.", "BAD_JSON");
  }
}

export class PanelDO implements DurableObject {
  private config: AppConfig;
  private store: Store;
  private hub = new Hub();
  private bridge: Bridge;
  private limiter = new LoginLimiter();
  private cancelInFlight = new Set<string>();
  private sessionWaiters = new Map<string, Array<() => void>>();

  constructor(
    private readonly ctx: DurableObjectState,
    env: Env,
  ) {
    this.config = loadConfig(env);
    this.store = new Store(ctx, this.config);
    this.bridge = new GitHubBridge(this.config);
  }

  async fetch(request: Request): Promise<Response> {
    try {
      this.store.ensureLoaded();
      return await this.route(request);
    } catch (error) {
      return errorJson(error);
    }
  }

  // ---------- helpers ----------
  private requireRun(id: unknown): RunRecord {
    if (typeof id !== "string" || !id) throw new HttpError(400, "A run id is required.", "RUN_ID_REQUIRED");
    const run = this.store.getRun(id);
    if (!run) throw new HttpError(404, "Run not found.", "RUN_NOT_FOUND");
    return run;
  }

  private requireThread(id: string): ThreadRecord {
    const thread = this.store.getThread(id);
    if (!thread) throw new HttpError(404, "Session not found.", "THREAD_NOT_FOUND");
    return thread;
  }

  private publishRun(run: RunRecord, extra?: Record<string, unknown>): void {
    this.hub.publish(run.threadId, "run", { run: this.store.toRunSummary(run), ...extra });
  }

  private hasActiveRun(thread: ThreadRecord): boolean {
    if (!thread.activeRunId) return false;
    const run = this.store.getRun(thread.activeRunId);
    if (!run || !isActiveState(run.state)) {
      delete thread.activeRunId;
      return false;
    }
    return true;
  }

  private validateMessage(raw: unknown): string {
    if (typeof raw !== "string") throw new HttpError(400, "Message is required.", "MESSAGE_REQUIRED");
    const message = raw.trim();
    if (!message) throw new HttpError(400, "Write a message first.", "MESSAGE_REQUIRED");
    const chars = Array.from(message).length;
    if (chars > this.config.limits.messageChars) {
      throw new HttpError(
        400,
        `Message is too long (${chars.toLocaleString("en-US")} characters). Keep it under ${this.config.limits.messageChars.toLocaleString("en-US")} characters.`,
        "MESSAGE_TOO_LONG",
      );
    }
    const bytes = byteLength(message);
    if (bytes > this.config.limits.messageBytes) {
      throw new HttpError(
        400,
        `Message is too long in UTF-8 bytes (${bytes.toLocaleString("en-US")}). Keep it under ${this.config.limits.messageBytes.toLocaleString("en-US")} bytes.`,
        "MESSAGE_TOO_LONG",
      );
    }
    return message;
  }

  private requirePanelSecret(request: Request): void {
    const provided = request.headers.get("x-panel-secret") || "";
    if (!provided || !safeEqual(provided, this.config.panelSecret)) {
      throw new HttpError(401, "Invalid panel secret.", "BAD_PANEL_SECRET");
    }
  }

  private requireAuth(request: Request): void {
    const token = parseCookies(request.headers.get("cookie") || undefined)[SESSION_COOKIE];
    if (!verifySessionToken(token, this.config.sessionSecret)) {
      throw new HttpError(401, "Sign in to continue.", "UNAUTHORIZED");
    }
  }

  private requireSameOrigin(request: Request): void {
    const origin = request.headers.get("origin");
    if (!origin) return;
    // On Workers the Host header is not exposed through request.headers - it lives in the URL.
    // Reading the header returned null and every browser write was rejected as cross-origin.
    const host = new URL(request.url).host;
    try {
      if (new URL(origin).host !== host) throw new HttpError(403, "Cross-origin request blocked.", "BAD_ORIGIN");
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(403, "Cross-origin request blocked.", "BAD_ORIGIN");
    }
  }

  // ---------- sessions ----------
  private notifySession(sessionId: string): void {
    const waiters = this.sessionWaiters.get(sessionId);
    if (!waiters) return;
    this.sessionWaiters.delete(sessionId);
    for (const resolve of waiters) resolve();
  }

  private waitForSession(sessionId: string, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const waiters = this.sessionWaiters.get(sessionId) ?? [];
      waiters.push(done);
      this.sessionWaiters.set(sessionId, waiters);
      setTimeout(done, Math.max(0, ms));
    });
  }

  /** Record that the runner is alive: every next-turn poll and every beat counts. */
  private touchSession(session: SessionRecord): void {
    session.lastSeenAt = nowIso();
    this.store.saveSession(session);
  }

  /**
   * A session whose runner stopped signalling is a corpse: the job was cancelled from GitHub, the runner
   * crashed, or the six-hour cap killed it before it could say so. Nothing will ever answer its queue, so
   * the panel marks it dead with a reason and fails the turns nobody will run, instead of leaving a
   * spinner that never resolves.
   */
  private reapSession(session: SessionRecord): boolean {
    if (session.state !== "open") return false;
    const seen = Date.parse(session.lastSeenAt || session.createdAt);
    if (Number.isFinite(seen) && Date.now() - seen < this.config.sessionStaleMs) return false;
    const seconds = Math.round(this.config.sessionStaleMs / 1000);
    const reason = `The runner stopped answering ${seconds}s ago, so this session ended. Nothing was running; send the message again to start a new one.`;
    const orphans = [...session.queue.map((turn) => turn.runId)];
    if (session.currentRunId) orphans.push(session.currentRunId);
    session.queue = [];
    session.state = "dead";
    session.reason = reason;
    session.closedAt = nowIso();
    session.currentRunId = undefined;
    this.store.saveSession(session);
    for (const runId of orphans) {
      const run = this.store.getRun(runId);
      if (!run || isTerminalState(run.state)) continue;
      const failed = this.store.patchRun(runId, {
        state: "failed",
        error: reason,
        finishedAt: nowIso(),
        cancelRequested: false,
      } as Partial<RunRecord>);
      if (failed) this.publishRun(failed);
    }
    this.notifySession(session.id);
    return true;
  }

  /** The session that may take another turn, after reaping one whose runner is gone. */
  private liveSessionForThread(threadId: string): SessionRecord | undefined {
    const session = this.store.openSessionForThread(threadId);
    if (!session) return undefined;
    if (this.reapSession(session)) return undefined;
    return session;
  }

  /**
   * Stop a session whose current turn has already finished: the Actions job is alive and parked in its
   * next-turn poll, so cancelling it is the only thing that ends it. The last turn is marked cancelled so
   * the panel shows the session ended rather than a run that quietly finished.
   */
  private async stopIdleSession(session: SessionRecord, run: RunRecord): Promise<void> {
    session.state = "stopping";
    this.store.saveSession(session);
    this.notifySession(session.id);
    const ghRunId = run.githubRunId || session.githubRunId;
    if (this.config.bridgeMode === "github" && ghRunId) {
      try {
        await this.bridge.cancel({ ...run, githubRunId: ghRunId });
      } catch (error) {
        // The job may have already ended (six-hour cap, runner crash): closing the session still matters.
        console.log("stopIdleSession cancel failed", error instanceof Error ? error.message : error);
      }
    }
    this.closeSession(session, "stopped from the panel");
    const patched = this.store.patchRun(run.id, { state: "cancelled", cancelRequested: false, finishedAt: nowIso() } as Partial<RunRecord>);
    if (patched) this.publishRun(patched);
  }

  private closeSession(session: SessionRecord, reason: string): void {
    session.state = "closed";
    session.reason = reason;
    session.closedAt = nowIso();
    session.currentRunId = undefined;
    this.store.saveSession(session);
    this.notifySession(session.id);
  }

  private sessionSummary(session: SessionRecord | undefined): Record<string, unknown> | null {
    if (!session) return null;
    return {
      id: session.id,
      state: session.state,
      queued: session.queue.length,
      currentRunId: session.currentRunId,
      githubRunId: session.githubRunId,
      githubRunUrl: session.githubRunUrl,
      reason: session.reason,
      lastSeenAt: session.lastSeenAt,
      createdAt: session.createdAt,
    };
  }

  private nextTurnBody(session: SessionRecord, turn: { runId: string; request: string; settings: RunSettings }): Record<string, unknown> {
    return {
      action: "turn",
      session: session.id,
      run: turn.runId,
      request: turn.request,
      repo: turn.settings.repo,
      ref: turn.settings.ref,
      model: resolveModels(turn.settings, this.config),
      agent: turn.settings.agent,
      android: turn.settings.android,
      context: this.store.buildContext(session.threadId),
    };
  }

  // ---------- ingestion ----------
  private githubRunIdFrom(value: unknown): string | undefined {
    const raw = typeof value === "number" && Number.isInteger(value) && value >= 0 ? String(value) : asString(value).trim();
    return /^\d{1,20}$/u.test(raw) ? raw : undefined;
  }

  private ingestStatus(payload: Record<string, unknown>): Record<string, unknown> {
    const run = this.requireRun(payload.id ?? payload.run);
    if (isTerminalState(run.state)) return { ok: true, ignored: true };
    const patch: Parameters<Store["patchRun"]>[1] = { state: "running" as RunState };
    if (!run.startedAt) patch.startedAt = nowIso();
    const ghId = this.githubRunIdFrom(payload.github_run_id);
    if (ghId) patch.githubRunId = ghId;
    const ghUrl = sanitizeHttpUrl(payload.github_run_url);
    if (ghUrl) patch.githubRunUrl = ghUrl;
    const model = asString(payload.model).trim();
    if (model && model.length <= 200) patch.activeModel = model;
    const wasQueued = run.state === "queued";
    const updated = this.store.patchRun(run.id, patch, { bumpThread: wasQueued });
    if (!updated) throw new HttpError(404, "Run not found.", "RUN_NOT_FOUND");
    this.publishRun(updated);
    if (updated.cancelRequested && updated.githubRunId) {
      void this.performCancel(updated.id).catch((error: unknown) => {
        const current = this.store.getRun(updated.id);
        if (current && !isTerminalState(current.state)) {
          const reset = this.store.patchRun(current.id, { cancelRequested: false });
          if (reset) this.publishRun(reset);
        }
        console.warn(`[cancel] deferred cancel failed for ${updated.id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return { ok: true };
  }

  private ingestHeartbeat(payload: Record<string, unknown>): Record<string, unknown> {
    const run = this.requireRun(payload.id ?? payload.run);
    if (isTerminalState(run.state)) return { ok: true, ignored: true };
    this.store.touchHeartbeat(run.id);
    return { ok: true };
  }

  private ingestEvents(runId: string, rawEvents: unknown[]): Record<string, unknown> {
    const run = this.requireRun(runId);
    if (isTerminalState(run.state)) return { ok: true, ignored: true, accepted: 0 };
    if (!Array.isArray(rawEvents)) throw new HttpError(400, "events must be an array.", "EVENTS_INVALID");
    const events = normalizeInboundEvents(rawEvents.slice(0, 10_000));
    if (events.length === 0) return { ok: true, accepted: 0 };
    const result = this.store.appendEvents(run.id, events);
    if (!result.run) throw new HttpError(404, "Run not found.", "RUN_NOT_FOUND");
    if (result.added.length > 0) {
      this.hub.publish(run.threadId, "events", { runId: run.id, events: result.added });
    }
    if (result.stateChanged) this.publishRun(result.run);
    return { ok: true, accepted: result.added.length };
  }

  private ingestReport(payload: Record<string, unknown>): Record<string, unknown> {
    const run = this.requireRun(payload.id ?? payload.run);
    if (run.state === "cancelled") return { ok: true, ignored: true };

    const completed = payload.state === "ok";
    const state: RunState = completed ? "completed" : "failed";
    let finishedAt = nowIso();
    const rawFinished = asString(payload.finished).trim();
    if (rawFinished) {
      const parsed = new Date(rawFinished);
      if (!Number.isNaN(parsed.getTime())) finishedAt = parsed.toISOString();
    }

    let replacedEvents = null;
    if (typeof payload.transcript === "string" && payload.transcript.trim()) {
      replacedEvents = this.store.backfillEvents(run.id, eventsFromTranscript(payload.transcript));
    }
    const current = this.store.getRun(run.id) ?? run;
    const summary = summarizeEvents(current.events);

    let report = typeof payload.report === "string" ? truncateBytes(payload.report, this.config.maxReportBytes) : "";
    if (!report && summary.text) report = truncateBytes(summary.text, this.config.maxReportBytes);

    const attempts = parseAttempts(payload.attempts);
    const modelUsed = truncateBytes(asString(payload.model).trim(), 200) || undefined;
    const branch = truncateBytes(asString(payload.branch).trim(), 200) || undefined;
    const pr = sanitizeHttpUrl(payload.pr);
    const sessionId = truncateBytes(asString(payload.session).trim(), 200) || summary.sessionId || current.sessionId || undefined;
    const transcriptPath = truncateBytes(asString(payload.transcript_path).trim(), 300) || undefined;
    const transcriptBytes = asNumber(payload.transcript_bytes);
    const durationSec = asNumber(payload.duration);
    let durationMs = durationSec !== undefined ? Math.max(0, Math.round(durationSec * 1000)) : undefined;
    if (durationMs === undefined && current.startedAt) {
      durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(current.startedAt));
    }
    const githubRunId = this.githubRunIdFrom(payload.github_run_id) || current.githubRunId;
    const githubRunUrl = sanitizeHttpUrl(payload.github_run_url) || current.githubRunUrl;

    let error: string | undefined;
    if (!completed) {
      const hint = asString(payload.error_hint).trim();
      error = hint ? truncateBytes(hint, 500) : describeFailure(current.events, attempts);
    }

    const updated = this.store.finalizeRun(run.id, {
      state,
      report,
      finishedAt,
      attempts,
      durationMs,
      modelUsed,
      branch,
      pr,
      sessionId,
      transcriptPath,
      transcriptBytes,
      githubRunId,
      githubRunUrl,
      error,
      eventsTruncated: current.eventsTruncated,
      eventCount: current.events.length,
      cancelRequested: false,
    });
    if (!updated) throw new HttpError(404, "Run not found.", "RUN_NOT_FOUND");

    if (replacedEvents) {
      this.hub.publish(run.threadId, "events.replace", { runId: run.id, events: replacedEvents });
    }
    this.publishRun(updated, { report: updated.report });
    return { ok: true };
  }

  private ingestLog(runId: string, log: string): Record<string, unknown> {
    const run = this.requireRun(runId);
    const updated = this.store.setRunLog(run.id, log);
    if (!updated) throw new HttpError(404, "Run not found.", "RUN_NOT_FOUND");
    this.publishRun(updated);
    this.hub.publish(run.threadId, "log", { runId: run.id });
    return { ok: true };
  }

  private async performCancel(runId: string): Promise<void> {
    if (this.cancelInFlight.has(runId)) return;
    this.cancelInFlight.add(runId);
    try {
      const run = this.store.getRun(runId);
      if (!run || isTerminalState(run.state)) return;
      await this.bridge.cancel(run);
      const current = this.store.getRun(runId);
      if (!current || isTerminalState(current.state)) return;
      const finishedAt = nowIso();
      const durationMs = current.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(current.startedAt)) : undefined;
      const finalized = this.store.finalizeRun(runId, {
        state: "cancelled",
        error: "Cancelled from the panel.",
        finishedAt,
        durationMs,
        cancelRequested: false,
      });
      if (finalized) this.publishRun(finalized);
    } finally {
      this.cancelInFlight.delete(runId);
    }
  }

  private async dispatchRun(run: RunRecord, request: string, settings: RunSettings, sessionId?: string): Promise<string | undefined> {
    const context = this.store.buildContext(run.threadId);
    const resolvedModel = resolveModels(settings, this.config);
    const dispatchRequest: DispatchRequest = {
      runId: run.id,
      sessionId,
      threadId: run.threadId,
      request,
      context,
      settings,
      resolvedModel,
    };
    try {
      await this.bridge.dispatch(dispatchRequest);
      const updated = this.store.patchRun(run.id, { dispatchedAt: nowIso() });
      if (updated) this.publishRun(updated);
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown bridge error";
      const failed = this.store.finalizeRun(run.id, {
        state: "failed",
        error: `Dispatch failed: ${message}`,
        finishedAt: nowIso(),
        durationMs: 0,
      });
      if (failed) this.publishRun(failed, { report: "" });
      return message;
    }
  }

  // ---------- routing ----------
  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (path === "/api/health") {
      return json({ ok: true, version: this.config.version, time: nowIso(), runtime: "workers" });
    }

    // ---- auth ----
    if (path === "/api/auth/status" && method === "GET") {
      const token = parseCookies(request.headers.get("cookie") || undefined)[SESSION_COOKIE];
      return json({ authenticated: verifySessionToken(token, this.config.sessionSecret) });
    }

    if (path === "/api/auth/login" && method === "POST") {
      const key = request.headers.get("cf-connecting-ip") || "unknown";
      const limit = this.limiter.check(key);
      if (!limit.allowed) {
        return json(
          { error: `Too many attempts. Try again in ${limit.retryAfterSec} seconds.`, code: "RATE_LIMITED" },
          429,
          { "retry-after": String(limit.retryAfterSec) },
        );
      }
      const body = await readJson(request);
      const password = typeof body.password === "string" ? body.password : "";
      if (!password || !safeEqual(password, this.config.panelPassword)) {
        this.limiter.recordFailure(key);
        throw new HttpError(401, "Incorrect password.", "BAD_PASSWORD");
      }
      this.limiter.reset(key);
      const { token, expiresAt } = createSessionToken(this.config.sessionSecret, this.config.sessionTtlMs);
      const maxAge = Math.floor(this.config.sessionTtlMs / 1000);
      return json(
        { ok: true, expiresAt: new Date(expiresAt).toISOString() },
        200,
        { "set-cookie": `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Secure; Path=/; Max-Age=${maxAge}` },
      );
    }

    if (path === "/api/auth/logout" && method === "POST") {
      return json({ ok: true }, 200, {
        "set-cookie": `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Secure; Path=/; Max-Age=0`,
      });
    }

    // ---- workflow callbacks (X-Panel-Secret) ----
    if (path === "/api/status" && method === "POST") {
      this.requirePanelSecret(request);
      return json(this.ingestStatus(await readJson(request)));
    }
    if (path === "/api/heartbeat" && method === "POST") {
      this.requirePanelSecret(request);
      return json(this.ingestHeartbeat(await readJson(request)));
    }
    if (path === "/api/events" && method === "POST") {
      this.requirePanelSecret(request);
      const body = await readJson(request);
      const runId = asString(body.run ?? body.runId ?? body.id);
      if (!Array.isArray(body.events)) throw new HttpError(400, "events must be an array.", "EVENTS_INVALID");
      return json(this.ingestEvents(runId, body.events));
    }
    if (path === "/api/report" && method === "POST") {
      this.requirePanelSecret(request);
      return json(this.ingestReport(await readJson(request)));
    }
    if (path === "/api/log" && method === "POST") {
      this.requirePanelSecret(request);
      const body = await readJson(request);
      const run = this.requireRun(body.id ?? body.run);
      if (typeof body.log !== "string") throw new HttpError(400, "log must be a string.", "LOG_INVALID");
      return json(this.ingestLog(run.id, body.log));
    }

    // ---- session loop (X-Panel-Secret) ----
    if (path === "/api/session/next" && method === "POST") {
      this.requirePanelSecret(request);
      const body = await readJson(request);
      const session = this.store.getSession(asString(body.session));
      if (!session) throw new HttpError(404, "Session not found.", "SESSION_NOT_FOUND");
      this.touchSession(session);
      const deadline = Date.now() + 25_000;
      for (;;) {
        const turn = session.queue.shift();
        if (turn) {
          session.currentRunId = turn.runId;
          this.store.saveSession(session);
          return json(this.nextTurnBody(session, turn));
        }
        if (session.state === "stopping") {
          this.closeSession(session, "stopped from the panel");
          return json({ action: "stop", reason: session.reason });
        }
        if (session.state === "closed") {
          return json({ action: "stop", reason: session.reason || "session closed" });
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return json({ action: "wait", ttl: 5, session: this.sessionSummary(session) });
        await this.waitForSession(session.id, remaining);
      }
    }

    if (path === "/api/session/beat" && method === "POST") {
      this.requirePanelSecret(request);
      const body = await readJson(request);
      const session = this.store.getSession(asString(body.session));
      if (!session) throw new HttpError(404, "Session not found.", "SESSION_NOT_FOUND");
      const ghId = this.githubRunIdFrom(body.github_run_id);
      const ghUrl = sanitizeHttpUrl(body.github_run_url);
      if (ghId) session.githubRunId = ghId;
      if (ghUrl) session.githubRunUrl = ghUrl;
      this.touchSession(session);
      const runId = asString(body.run).trim() || session.currentRunId;
      if (runId) {
        const run = this.store.getRun(runId);
        if (run && !isTerminalState(run.state)) {
          const touched = this.store.touchHeartbeat(runId);
          if (touched) this.publishRun(touched);
        }
      }
      return json({ ok: true, stop: session.state === "stopping", session: this.sessionSummary(session) });
    }

    if (path === "/api/session/end" && method === "POST") {
      this.requirePanelSecret(request);
      const body = await readJson(request);
      const session = this.store.getSession(asString(body.session));
      if (!session) throw new HttpError(404, "Session not found.", "SESSION_NOT_FOUND");
      const reason = truncateBytes(asString(body.reason).trim() || "session ended", 300);
      if (session.state !== "closed") this.closeSession(session, reason);
      return json({ ok: true, session: this.sessionSummary(session) });
    }

    // ---- everything below needs a session ----
    this.requireAuth(request);
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") this.requireSameOrigin(request);

    if (path === "/api/config" && method === "GET") return json(publicConfig(this.config));

    if (path === "/api/threads" && method === "GET") return json({ threads: this.store.listThreads() });

    if (path === "/api/threads" && method === "POST") {
      const body = await readJson(request);
      const message = this.validateMessage(body.message);
      const settings = normalizeSettings(body.settings ?? defaultSettings(this.config), this.config);
      const thread = this.store.createThread(settings, message);
      const session = this.store.createSession(thread);
      const run = this.store.createRun(thread, message, settings);
      session.currentRunId = run.id;
      this.store.saveSession(session);
      this.hub.publish(thread.id, "run", { run: this.store.toRunSummary(run) });
      const warning = await this.dispatchRun(run, message, settings, session.id);
      const latestRun = this.store.getRun(run.id) ?? run;
      return json(
        {
          thread: this.store.threadSummary(thread),
          run: this.store.toRunDetail(latestRun),
          session: this.sessionSummary(this.store.getSession(session.id)),
          ...(warning ? { warning } : {}),
        },
        201,
      );
    }

    const threadMatch = path.match(/^\/api\/threads\/([^/]+)$/u);
    if (threadMatch && method === "GET") {
      const thread = this.requireThread(decodeURIComponent(threadMatch[1]));
      const live = this.liveSessionForThread(thread.id);
      const shown = live ?? this.store.listSessions().find((candidate) => candidate.threadId === thread.id);
      return json({ thread: this.store.getThreadDetail(thread.id), session: this.sessionSummary(shown) });
    }

    if (threadMatch && method === "PATCH") {
      const thread = this.requireThread(decodeURIComponent(threadMatch[1]));
      const body = await readJson(request);
      const title = (typeof body.title === "string" ? body.title : "").replace(/\s+/g, " ").trim();
      if (!title) throw new HttpError(400, "Title cannot be empty.", "TITLE_REQUIRED");
      if (Array.from(title).length > 80) throw new HttpError(400, "Title must be 80 characters or fewer.", "TITLE_TOO_LONG");
      const updated = this.store.renameThread(thread.id, title);
      if (!updated) throw new HttpError(404, "Session not found.", "THREAD_NOT_FOUND");
      const summary = this.store.threadSummary(updated);
      this.hub.publish(thread.id, "thread", { thread: summary });
      return json({ thread: summary });
    }

    if (threadMatch && method === "DELETE") {
      const thread = this.requireThread(decodeURIComponent(threadMatch[1]));
      if (this.hasActiveRun(thread)) {
        throw new HttpError(409, "Cancel or finish the active run before deleting this session.", "RUN_ACTIVE");
      }
      this.store.deleteThread(thread.id);
      this.hub.publish(thread.id, "deleted", { threadId: thread.id });
      this.hub.closeThread(thread.id);
      return json({ ok: true });
    }

    const messagesMatch = path.match(/^\/api\/threads\/([^/]+)\/messages$/u);
    if (messagesMatch && method === "POST") {
      const thread = this.requireThread(decodeURIComponent(messagesMatch[1]));
      const body = await readJson(request);
      const message = this.validateMessage(body.message);
      const settings = normalizeSettings(body.settings ?? thread.settings, this.config);
      this.store.updateThreadSettings(thread, settings, true);

      const open = this.liveSessionForThread(thread.id);
      if (open) {
        // The session's Actions run is already alive: queue the turn instead of paying for a new run.
        const run = this.store.createRun(thread, message, settings);
        open.queue.push({ runId: run.id, request: message, settings, createdAt: nowIso() });
        this.store.saveSession(open);
        this.hub.publish(thread.id, "run", { run: this.store.toRunSummary(run) });
        this.notifySession(open.id);
        return json(
          {
            thread: this.store.threadSummary(thread),
            run: this.store.toRunDetail(run),
            session: this.sessionSummary(open),
          },
          201,
        );
      }

      if (this.hasActiveRun(thread)) {
        throw new HttpError(409, "Finish or cancel the current run before sending another message.", "RUN_ACTIVE");
      }
      const session = this.store.createSession(thread);
      const run = this.store.createRun(thread, message, settings);
      session.currentRunId = run.id;
      this.store.saveSession(session);
      this.hub.publish(thread.id, "run", { run: this.store.toRunSummary(run) });
      const warning = await this.dispatchRun(run, message, settings, session.id);
      const latestRun = this.store.getRun(run.id) ?? run;
      return json(
        {
          thread: this.store.threadSummary(thread),
          run: this.store.toRunDetail(latestRun),
          session: this.sessionSummary(this.store.getSession(session.id)),
          ...(warning ? { warning } : {}),
        },
        201,
      );
    }

    const streamMatch = path.match(/^\/api\/threads\/([^/]+)\/stream$/u);
    if (streamMatch && method === "GET") {
      const thread = this.requireThread(decodeURIComponent(streamMatch[1]));
      return this.hub.subscribe(thread.id, () => this.store.getThreadDetail(thread.id));
    }

    const runMatch = path.match(/^\/api\/runs\/([^/]+)$/u);
    if (runMatch && method === "GET") {
      const run = this.requireRun(decodeURIComponent(runMatch[1]));
      return json({ run: this.store.toRunDetail(run) });
    }

    const logMatch = path.match(/^\/api\/runs\/([^/]+)\/log$/u);
    if (logMatch && method === "GET") {
      const run = this.requireRun(decodeURIComponent(logMatch[1]));
      return json({ log: run.log || "", logAvailable: Boolean(run.logAvailable) });
    }

    const cancelMatch = path.match(/^\/api\/runs\/([^/]+)\/cancel$/u);
    if (cancelMatch && method === "POST") {
      const run = this.requireRun(decodeURIComponent(cancelMatch[1]));
      // Stop means stop the session, not just this turn: the runner may be idle in its next-turn poll
      // with every turn already reported "completed". Looking up the owning session first is what lets
      // Stop work on an idle session instead of answering 409 because the last turn finished.
      const owner = this.store.listSessions().find((candidate) => candidate.currentRunId === run.id && candidate.state !== "closed");
      if (!isActiveState(run.state)) {
        if (!owner) throw new HttpError(409, "This run is not active.", "RUN_NOT_ACTIVE");
        await this.stopIdleSession(owner, run);
        return json({ ok: true, stoppedSession: owner.id, session: this.sessionSummary(owner) });
      }
      if (run.cancelRequested) return json({ ok: true, queued: true }, 202);
      if (owner) {
        owner.state = "stopping";
        this.store.saveSession(owner);
        this.notifySession(owner.id);
        if (!run.githubRunId && owner.githubRunId) this.store.patchRun(run.id, { githubRunId: owner.githubRunId, githubRunUrl: owner.githubRunUrl });
      }
      const marked = this.store.patchRun(run.id, { cancelRequested: true });
      if (marked) this.publishRun(marked);

      const latest = this.store.getRun(run.id) ?? run;
      if (this.config.bridgeMode === "github" && !latest.githubRunId) {
        // The runner has not sent its run id yet; ingestStatus performs the cancel as soon as it does.
        return json({ ok: true, queued: true }, 202);
      }

      try {
        await this.performCancel(run.id);
        if (owner && owner.state === "stopping") this.closeSession(owner, "stopped from the panel");
      } catch (error) {
        const current = this.store.getRun(run.id);
        if (current && isTerminalState(current.state)) return json({ ok: true, alreadyFinished: true });
        if (current) {
          const reset = this.store.patchRun(run.id, { cancelRequested: false });
          if (reset) this.publishRun(reset);
        }
        const message = error instanceof BridgeError || error instanceof Error ? error.message : "Could not cancel the run.";
        throw new HttpError(502, message, "CANCEL_FAILED");
      }
      return json({ ok: true });
    }

    return json({ error: "API route not found.", code: "NOT_FOUND" }, 404);
  }
}
