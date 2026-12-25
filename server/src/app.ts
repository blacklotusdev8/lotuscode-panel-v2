import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import type { OpenCodeEvent, RunSettings, RunState } from "../../shared/types";
import { LoginLimiter, SESSION_COOKIE, createSessionToken, verifySessionToken } from "./auth";
import { defaultSettings, normalizeSettings, publicConfig, resolveModels, type AppConfig } from "./config";
import {
  describeFailure,
  eventsFromTranscript,
  normalizeInboundEvents,
  parseAttempts,
  summarizeEvents,
} from "./events";
import { BridgeError, GitHubBridge, type Bridge, type DispatchRequest } from "./github";
import { Hub } from "./hub";
import { MockBridge, type MockHandlers } from "./mock";
import { Store, isActiveState, isTerminalState, type RunRecord, type ThreadRecord } from "./store";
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
} from "./util";

export interface AppContext {
  app: express.Express;
  config: AppConfig;
  store: Store;
  hub: Hub;
  bridge: Bridge;
  close: () => void;
}

type Handler = (req: Request, res: Response, next: NextFunction) => unknown;

export function createApp(config: AppConfig): AppContext {
  const app = express();
  const store = new Store(config);
  const hub = new Hub();
  const limiter = new LoginLimiter();
  let bridge!: Bridge;
  const cancelInFlight = new Set<string>();

  app.disable("x-powered-by");
  if (config.trustProxy) app.set("trust proxy", 1);

  // ---------- security headers ----------
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: https:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join("; "),
    );
    next();
  });

  app.use("/api", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  app.use(express.json({ limit: "2mb", type: ["application/json", "application/*+json"] }));

  // ---------- helpers ----------
  const requireRun = (id: unknown): RunRecord => {
    if (typeof id !== "string" || !id) throw new HttpError(400, "A run id is required.", "RUN_ID_REQUIRED");
    const run = store.getRun(id);
    if (!run) throw new HttpError(404, "Run not found.", "RUN_NOT_FOUND");
    return run;
  };

  const requireThread = (id: unknown): ThreadRecord => {
    if (typeof id !== "string" || !id) throw new HttpError(400, "A thread id is required.", "THREAD_ID_REQUIRED");
    const thread = store.getThread(id);
    if (!thread) throw new HttpError(404, "Session not found.", "THREAD_NOT_FOUND");
    return thread;
  };

  const publishRun = (run: RunRecord, extra?: Record<string, unknown>): void => {
    hub.publish(run.threadId, "run", { run: store.toRunSummary(run), ...extra });
  };

  const hasActiveRun = (thread: ThreadRecord): boolean => {
    if (!thread.activeRunId) return false;
    const run = store.getRun(thread.activeRunId);
    if (!run || !isActiveState(run.state)) {
      delete thread.activeRunId;
      return false;
    }
    return true;
  };

  const validateMessage = (raw: unknown): string => {
    if (typeof raw !== "string") throw new HttpError(400, "Message is required.", "MESSAGE_REQUIRED");
    const message = raw.trim();
    if (!message) throw new HttpError(400, "Write a message first.", "MESSAGE_REQUIRED");
    const chars = Array.from(message).length;
    if (chars > config.limits.messageChars) {
      throw new HttpError(
        400,
        `Message is too long (${chars.toLocaleString("en-US")} characters). Keep it under ${config.limits.messageChars.toLocaleString("en-US")} characters.`,
        "MESSAGE_TOO_LONG",
      );
    }
    const bytes = byteLength(message);
    if (bytes > config.limits.messageBytes) {
      throw new HttpError(
        400,
        `Message is too long in UTF-8 bytes (${bytes.toLocaleString("en-US")}). Keep it under ${config.limits.messageBytes.toLocaleString("en-US")} bytes.`,
        "MESSAGE_TOO_LONG",
      );
    }
    return message;
  };

  const dispatchRun = async (run: RunRecord, request: string, settings: RunSettings): Promise<string | undefined> => {
    const context = store.buildContext(run.threadId);
    const resolvedModel = resolveModels(settings, config);
    const dispatchRequest: DispatchRequest = {
      runId: run.id,
      threadId: run.threadId,
      request,
      context,
      settings,
      resolvedModel,
    };
    try {
      await bridge.dispatch(dispatchRequest);
      const updated = store.patchRun(run.id, { dispatchedAt: nowIso() }, { immediate: true });
      if (updated) publishRun(updated);
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown bridge error";
      const failed = store.finalizeRun(run.id, {
        state: "failed",
        error: `Dispatch failed: ${message}`,
        finishedAt: nowIso(),
        durationMs: 0,
      });
      if (failed) publishRun(failed, { report: "" });
      return message;
    }
  };

  // ---------- internal ingestion (also used by the mock bridge) ----------
  const githubRunIdFrom = (value: unknown): string | undefined => {
    const raw = typeof value === "number" && Number.isInteger(value) && value >= 0 ? String(value) : asString(value).trim();
    return /^\d{1,20}$/u.test(raw) ? raw : undefined;
  };

  const ingestStatus = (payload: Record<string, unknown>): Record<string, unknown> => {
    const run = requireRun(payload.id ?? payload.run);
    if (isTerminalState(run.state)) return { ok: true, ignored: true };
    const patch: Parameters<Store["patchRun"]>[1] = { state: "running" as RunState };
    if (!run.startedAt) patch.startedAt = nowIso();
    const ghId = githubRunIdFrom(payload.github_run_id);
    if (ghId) patch.githubRunId = ghId;
    const ghUrl = sanitizeHttpUrl(payload.github_run_url);
    if (ghUrl) patch.githubRunUrl = ghUrl;
    const model = asString(payload.model).trim();
    if (model && model.length <= 200) patch.activeModel = model;
    const wasQueued = run.state === "queued";
    const updated = store.patchRun(run.id, patch, { bumpThread: wasQueued });
    if (!updated) throw new HttpError(404, "Run not found.", "RUN_NOT_FOUND");
    publishRun(updated);
    if (updated.cancelRequested && updated.githubRunId) {
      void performCancel(updated.id).catch((error: unknown) => {
        const current = store.getRun(updated.id);
        if (current && !isTerminalState(current.state)) {
          const reset = store.patchRun(current.id, { cancelRequested: false }, { immediate: true });
          if (reset) publishRun(reset);
        }
        console.warn(`[cancel] deferred cancel failed for ${updated.id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return { ok: true };
  };

  const ingestHeartbeat = (payload: Record<string, unknown>): Record<string, unknown> => {
    const run = requireRun(payload.id ?? payload.run);
    if (isTerminalState(run.state)) return { ok: true, ignored: true };
    store.touchHeartbeat(run.id);
    return { ok: true };
  };

  const ingestEvents = (runId: string, rawEvents: unknown[]): Record<string, unknown> => {
    const run = requireRun(runId);
    if (isTerminalState(run.state)) return { ok: true, ignored: true, accepted: 0 };
    if (!Array.isArray(rawEvents)) throw new HttpError(400, "events must be an array.", "EVENTS_INVALID");
    const events: OpenCodeEvent[] = normalizeInboundEvents(rawEvents.slice(0, 10_000));
    if (events.length === 0) return { ok: true, accepted: 0 };
    const result = store.appendEvents(run.id, events);
    if (!result.run) throw new HttpError(404, "Run not found.", "RUN_NOT_FOUND");
    if (result.added.length > 0) {
      hub.publish(run.threadId, "events", { runId: run.id, events: result.added });
    }
    if (result.stateChanged) publishRun(result.run);
    return { ok: true, accepted: result.added.length };
  };

  const ingestReport = (payload: Record<string, unknown>): Record<string, unknown> => {
    const run = requireRun(payload.id ?? payload.run);
    if (run.state === "cancelled") return { ok: true, ignored: true };

    const completed = payload.state === "ok";
    const state: RunState = completed ? "completed" : "failed";
    let finishedAt = nowIso();
    const rawFinished = asString(payload.finished).trim();
    if (rawFinished) {
      const parsed = new Date(rawFinished);
      if (!Number.isNaN(parsed.getTime())) finishedAt = parsed.toISOString();
    }

    let replacedEvents: OpenCodeEvent[] | null = null;
    if (typeof payload.transcript === "string" && payload.transcript.trim()) {
      const parsed = eventsFromTranscript(payload.transcript);
      replacedEvents = store.backfillEvents(run.id, parsed);
    }
    const current = store.getRun(run.id) ?? run;
    const summary = summarizeEvents(current.events);

    let report = typeof payload.report === "string" ? truncateBytes(payload.report, config.maxReportBytes) : "";
    if (!report && summary.text) report = truncateBytes(summary.text, config.maxReportBytes);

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
    const githubRunId = githubRunIdFrom(payload.github_run_id) || current.githubRunId;
    const githubRunUrl = sanitizeHttpUrl(payload.github_run_url) || current.githubRunUrl;

    let error: string | undefined;
    if (!completed) {
      const hint = asString(payload.error_hint).trim();
      error = hint ? truncateBytes(hint, 500) : describeFailure(current.events, attempts);
    }

    const updated = store.finalizeRun(run.id, {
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
      hub.publish(run.threadId, "events.replace", { runId: run.id, events: replacedEvents });
    }
    publishRun(updated, { report: updated.report });
    return { ok: true };
  };

  const ingestLog = (runId: string, log: string): Record<string, unknown> => {
    const run = requireRun(runId);
    const updated = store.setRunLog(run.id, log);
    if (!updated) throw new HttpError(404, "Run not found.", "RUN_NOT_FOUND");
    publishRun(updated);
    hub.publish(run.threadId, "log", { runId: run.id });
    return { ok: true };
  };

  const performCancel = async (runId: string): Promise<void> => {
    if (cancelInFlight.has(runId)) return;
    cancelInFlight.add(runId);
    try {
      const run = store.getRun(runId);
      if (!run || isTerminalState(run.state)) return;
      await bridge.cancel(run);
      const current = store.getRun(runId);
      if (!current || isTerminalState(current.state)) return;
      const finishedAt = nowIso();
      const durationMs = current.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(current.startedAt)) : undefined;
      const finalized = store.finalizeRun(runId, {
        state: "cancelled",
        error: "Cancelled from the panel.",
        finishedAt,
        durationMs,
        cancelRequested: false,
      });
      if (finalized) publishRun(finalized);
    } finally {
      cancelInFlight.delete(runId);
    }
  };

  const handlers: MockHandlers = {
    status: (payload) => {
      ingestStatus(payload);
    },
    events: (runId, events) => {
      ingestEvents(runId, events);
    },
    report: (payload) => {
      ingestReport(payload);
    },
    log: (runId, log) => {
      ingestLog(runId, log);
    },
  };

  bridge = config.bridgeMode === "mock" ? new MockBridge(handlers) : new GitHubBridge(config);

  // ---------- public routes ----------
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, version: config.version, time: nowIso() });
  });

  app.get("/api/auth/status", (req, res) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    res.json({ authenticated: verifySessionToken(token, config.sessionSecret) });
  });

  const isSecureRequest = (req: Request): boolean => {
    if (config.cookieSecure === true) return true;
    if (config.cookieSecure === false) return false;
    return req.secure || req.protocol === "https";
  };

  app.post("/api/auth/login", (req, res) => {
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const limit = limiter.check(key);
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSec));
      throw new HttpError(429, `Too many attempts. Try again in ${limit.retryAfterSec} seconds.`, "RATE_LIMITED");
    }
    const body = isRecord(req.body) ? req.body : {};
    const password = typeof body.password === "string" ? body.password : "";
    if (!password || !safeEqual(password, config.panelPassword)) {
      limiter.recordFailure(key);
      throw new HttpError(401, "Incorrect password.", "BAD_PASSWORD");
    }
    limiter.reset(key);
    const { token, expiresAt } = createSessionToken(config.sessionSecret, config.sessionTtlMs);
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: isSecureRequest(req),
      path: "/",
      maxAge: config.sessionTtlMs,
    });
    res.json({ ok: true, expiresAt: new Date(expiresAt).toISOString() });
  });

  app.post("/api/auth/logout", (req, res) => {
    res.clearCookie(SESSION_COOKIE, {
      httpOnly: true,
      sameSite: "lax",
      secure: isSecureRequest(req),
      path: "/",
    });
    res.json({ ok: true });
  });

  // ---------- callback routes (X-Panel-Secret) ----------
  const requirePanelSecret: Handler = (req, _res, next) => {
    const provided = req.header("x-panel-secret") || "";
    if (!provided || !safeEqual(provided, config.panelSecret)) {
      throw new HttpError(401, "Invalid panel secret.", "BAD_PANEL_SECRET");
    }
    next();
  };

  app.post("/api/status", requirePanelSecret, (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    res.json(ingestStatus(body));
  });

  app.post("/api/heartbeat", requirePanelSecret, (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    res.json(ingestHeartbeat(body));
  });

  app.post("/api/events", requirePanelSecret, (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    const runId = asString(body.run ?? body.runId ?? body.id);
    if (!Array.isArray(body.events)) throw new HttpError(400, "events must be an array.", "EVENTS_INVALID");
    res.json(ingestEvents(runId, body.events));
  });

  app.post("/api/report", requirePanelSecret, (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    res.json(ingestReport(body));
  });

  app.post("/api/log", requirePanelSecret, (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    const run = requireRun(body.id ?? body.run);
    if (typeof body.log !== "string") throw new HttpError(400, "log must be a string.", "LOG_INVALID");
    res.json(ingestLog(run.id, body.log));
  });

  // ---------- auth + same-origin guard for the browser API ----------
  const requireAuth: Handler = (req, _res, next) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!verifySessionToken(token, config.sessionSecret)) {
      throw new HttpError(401, "Sign in to continue.", "UNAUTHORIZED");
    }
    next();
  };

  const requireSameOrigin: Handler = (req, _res, next) => {
    const origin = req.header("origin");
    if (!origin) {
      next();
      return;
    }
    try {
      const originHost = new URL(origin).host;
      if (originHost !== req.header("host")) {
        throw new HttpError(403, "Cross-origin request blocked.", "BAD_ORIGIN");
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(403, "Cross-origin request blocked.", "BAD_ORIGIN");
    }
    next();
  };

  const protectedApi = express.Router();
  protectedApi.use(requireAuth);
  protectedApi.use((req, _res, next) => {
    const method = req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      next();
      return;
    }
    requireSameOrigin(req, _res, next);
  });

  protectedApi.get("/config", (_req, res) => {
    res.json(publicConfig(config));
  });

  protectedApi.get("/threads", (_req, res) => {
    res.json({ threads: store.listThreads() });
  });

  protectedApi.post("/threads", async (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    const message = validateMessage(body.message);
    const settings = normalizeSettings(body.settings ?? defaultSettings(config), config);
    const thread = store.createThread(settings, message);
    const run = store.createRun(thread, message, settings);
    hub.publish(thread.id, "run", { run: store.toRunSummary(run) });
    const warning = await dispatchRun(run, message, settings);
    const latestRun = store.getRun(run.id) ?? run;
    res.status(201).json({
      thread: store.threadSummary(thread),
      run: store.toRunDetail(latestRun),
      ...(warning ? { warning } : {}),
    });
  });

  protectedApi.get("/threads/:id", (req, res) => {
    const thread = requireThread(req.params.id);
    res.json({ thread: store.getThreadDetail(thread.id) });
  });

  protectedApi.patch("/threads/:id", (req, res) => {
    const thread = requireThread(req.params.id);
    const body = isRecord(req.body) ? req.body : {};
    const title = (typeof body.title === "string" ? body.title : "").replace(/\s+/g, " ").trim();
    if (!title) throw new HttpError(400, "Title cannot be empty.", "TITLE_REQUIRED");
    if (Array.from(title).length > 80) throw new HttpError(400, "Title must be 80 characters or fewer.", "TITLE_TOO_LONG");
    const updated = store.renameThread(thread.id, title);
    if (!updated) throw new HttpError(404, "Session not found.", "THREAD_NOT_FOUND");
    const summary = store.threadSummary(updated);
    hub.publish(thread.id, "thread", { thread: summary });
    res.json({ thread: summary });
  });

  protectedApi.delete("/threads/:id", (req, res) => {
    const thread = requireThread(req.params.id);
    if (hasActiveRun(thread)) {
      throw new HttpError(409, "Cancel or finish the active run before deleting this session.", "RUN_ACTIVE");
    }
    store.deleteThread(thread.id);
    hub.publish(thread.id, "deleted", { threadId: thread.id });
    hub.closeThread(thread.id);
    res.json({ ok: true });
  });

  protectedApi.post("/threads/:id/messages", async (req, res) => {
    const thread = requireThread(req.params.id);
    if (hasActiveRun(thread)) {
      throw new HttpError(409, "Finish or cancel the current run before sending another message.", "RUN_ACTIVE");
    }
    const body = isRecord(req.body) ? req.body : {};
    const message = validateMessage(body.message);
    const settings = normalizeSettings(body.settings ?? thread.settings, config);
    store.updateThreadSettings(thread, settings, true);
    const run = store.createRun(thread, message, settings);
    hub.publish(thread.id, "run", { run: store.toRunSummary(run) });
    const warning = await dispatchRun(run, message, settings);
    const latestRun = store.getRun(run.id) ?? run;
    res.status(201).json({
      thread: store.threadSummary(thread),
      run: store.toRunDetail(latestRun),
      ...(warning ? { warning } : {}),
    });
  });

  protectedApi.get("/threads/:id/stream", (req, res) => {
    const thread = requireThread(req.params.id);
    hub.subscribe(req, res, thread.id, () => store.getThreadDetail(thread.id));
  });

  protectedApi.get("/runs/:id", (req, res) => {
    const run = requireRun(req.params.id);
    res.json({ run: store.toRunDetail(run) });
  });

  protectedApi.get("/runs/:id/log", (req, res) => {
    const run = requireRun(req.params.id);
    res.json({ log: run.log || "", logAvailable: Boolean(run.logAvailable) });
  });

  protectedApi.post("/runs/:id/cancel", async (req, res) => {
    const run = requireRun(req.params.id);
    if (!isActiveState(run.state)) {
      throw new HttpError(409, "This run is not active.", "RUN_NOT_ACTIVE");
    }
    if (run.cancelRequested) {
      res.status(202).json({ ok: true, queued: true });
      return;
    }
    const marked = store.patchRun(run.id, { cancelRequested: true }, { immediate: true });
    if (marked) publishRun(marked);

    const latest = store.getRun(run.id) ?? run;
    if (config.bridgeMode === "github" && !latest.githubRunId) {
      // The runner has not sent its run id yet; ingestStatus will perform the cancel as soon as it does.
      res.status(202).json({ ok: true, queued: true });
      return;
    }

    try {
      await performCancel(run.id);
    } catch (error) {
      const current = store.getRun(run.id);
      if (current && isTerminalState(current.state)) {
        res.json({ ok: true, alreadyFinished: true });
        return;
      }
      if (current) {
        const reset = store.patchRun(run.id, { cancelRequested: false }, { immediate: true });
        if (reset) publishRun(reset);
      }
      const message = error instanceof BridgeError || error instanceof Error ? error.message : "Could not cancel the run.";
      throw new HttpError(502, message, "CANCEL_FAILED");
    }
    res.json({ ok: true });
  });

  app.use("/api", protectedApi);

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API route not found.", code: "NOT_FOUND" });
  });

  // ---------- static frontend ----------
  const indexHtml = path.join(config.webDist, "index.html");
  if (fs.existsSync(indexHtml)) {
    app.use(
      express.static(config.webDist, {
        index: false,
        maxAge: "1h",
        setHeaders: (res, filePath) => {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          }
        },
      }),
    );
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(indexHtml);
    });
  } else {
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      res
        .status(200)
        .type("text/plain")
        .send("OpenCode panel API is running. Build the frontend with `npm run build`, or run `npm run dev` and open http://localhost:5173.");
    });
  }

  // ---------- error handler ----------
  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
      return;
    }
    const typed = error as { type?: string; status?: number; message?: string };
    if (typed?.type === "entity.too.large" || typed?.status === 413) {
      res.status(413).json({ error: "Request body is too large.", code: "BODY_TOO_LARGE" });
      return;
    }
    if (typed?.type === "entity.parse.failed" || (typed?.status === 400 && typeof typed?.message === "string" && typed.message.includes("JSON"))) {
      res.status(400).json({ error: "Request body is not valid JSON.", code: "BAD_JSON" });
      return;
    }
    console.error(`[server] unhandled error on ${req.method} ${req.path}:`, error instanceof Error ? error.stack || error.message : error);
    res.status(500).json({ error: "Internal server error.", code: "INTERNAL" });
  });

  const close = () => {
    hub.closeAll();
    bridge.shutdown();
    store.flushAll();
  };

  return { app, config, store, hub, bridge, close };
}
