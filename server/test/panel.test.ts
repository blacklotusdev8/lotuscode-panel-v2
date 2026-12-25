import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MODEL_CATALOG } from "../../shared/constants";
import type {
  PanelConfig,
  RunDetail,
  RunLogResponse,
  RunResponse,
  ThreadDetail,
  ThreadResponse,
  ThreadsResponse,
  ThreadSummary,
} from "../../shared/types";
import { createApp, type AppContext } from "../src/app";
import { loadConfig } from "../src/config";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Panel {
  ctx: AppContext;
  base: string;
  dataDir: string;
  close: () => Promise<void>;
}

interface JsonResult<T = any> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
}

async function requestJson<T = any>(url: string, init: RequestInit = {}): Promise<JsonResult<T>> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: any;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, headers: res.headers, body: body as T, text };
}

function makeDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "oc-panel-test-"));
}

function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function startPanel(env: Record<string, string> = {}, existingDataDir?: string): Promise<Panel> {
  const dataDir = existingDataDir ?? makeDataDir();
  const config = loadConfig({
    NODE_ENV: "test",
    BRIDGE_MODE: "mock",
    PANEL_PASSWORD: "test-password",
    PANEL_SECRET: "test-panel-secret",
    SESSION_SECRET: "test-session-secret",
    DATA_DIR: dataDir,
    WEB_DIST: path.join(dataDir, "no-web-dist"),
    ALLOWED_REPOS: "repo-a,repo-b",
    ...env,
  } as NodeJS.ProcessEnv);
  const ctx = createApp(config);
  const server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    ctx.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { ctx, base: `http://127.0.0.1:${port}`, dataDir, close };
}

async function login(base: string, password = "test-password"): Promise<{ cookie: string; res: JsonResult }> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  const text = await res.text();
  let body: any;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  const cookies = res.headers.getSetCookie();
  return {
    cookie: cookies.length ? cookies[0].split(";")[0] : "",
    res: { status: res.status, headers: res.headers, body, text },
  };
}

function browserHeaders(panel: Panel, cookie: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: cookie, Origin: panel.base, "Content-Type": "application/json", ...extra };
}

async function waitForRun(
  base: string,
  cookie: string,
  runId: string,
  predicate: (run: RunDetail) => boolean,
  timeoutMs = 12_000,
): Promise<RunDetail> {
  const deadline = Date.now() + timeoutMs;
  let last: RunDetail | undefined;
  while (Date.now() < deadline) {
    const res = await requestJson<RunResponse>(`${base}/api/runs/${runId}`, { headers: { Cookie: cookie } });
    if (res.status === 200 && predicate(res.body.run)) return res.body.run;
    last = res.body?.run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Run ${runId} did not reach the expected state in time (last state: ${last?.state ?? "unknown"})`);
}

interface SseFrame {
  event: string;
  data: any;
}

async function readSseUntil(
  res: Response,
  predicate: (frame: SseFrame, seen: SseFrame[]) => boolean,
  timeoutMs = 25_000,
): Promise<SseFrame[]> {
  assert.ok(res.body, "SSE response should have a readable body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const seen: SseFrame[] = [];
  let buffer = "";
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out waiting for SSE events")), timeoutMs);
  });
  try {
    for (;;) {
      const chunk = (await Promise.race([reader.read(), timeout])) as ReadableStreamReadResult<Uint8Array>;
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
        if (!raw.trim() || raw.startsWith(":")) continue;
        let event = "message";
        const dataLines: string[] = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) continue;
        const frame: SseFrame = { event, data: JSON.parse(dataLines.join("\n")) };
        seen.push(frame);
        if (predicate(frame, seen)) return seen;
      }
    }
    throw new Error(`SSE stream closed before the expected event. Seen: ${seen.map((frame) => frame.event).join(", ")}`);
  } finally {
    if (timer) clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
}

interface RecordedDispatch {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: { event_type: string; client_payload: Record<string, string> };
}

interface FakeGitHubState {
  dispatches: RecordedDispatch[];
  cancels: Array<{ url: string; headers: http.IncomingHttpHeaders }>;
  failNextDispatch: { status: number; message: string } | null;
}

interface FakeGitHub {
  base: string;
  state: FakeGitHubState;
  close: () => Promise<void>;
}

async function startFakeGitHub(): Promise<FakeGitHub> {
  const state: FakeGitHubState = { dispatches: [], cancels: [], failNextDispatch: null };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      const raw = Buffer.concat(chunks).toString("utf8");
      const cancelMatch = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/cancel$/u.exec(url);
      if (req.method === "POST" && /^\/repos\/[^/]+\/[^/]+\/dispatches$/u.test(url)) {
        const body = raw ? JSON.parse(raw) : {};
        state.dispatches.push({ url, headers: req.headers, body });
        if (state.failNextDispatch) {
          const failure = state.failNextDispatch;
          state.failNextDispatch = null;
          res.writeHead(failure.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: failure.message }));
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && cancelMatch) {
        state.cancels.push({ url, headers: req.headers });
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: `unexpected ${req.method} ${url}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    state,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function githubEnv(fake: FakeGitHub, extra: Record<string, string> = {}): Record<string, string> {
  return {
    BRIDGE_MODE: "github",
    GITHUB_OWNER: "acme",
    GITHUB_REPO: "opencode-agent",
    GITHUB_DISPATCH_TOKEN: "ghp_test_token",
    GITHUB_API_URL: fake.base,
    PUBLIC_URL: "https://panel.example.com/",
    ...extra,
  };
}

const CALLBACK_HEADERS = { "Content-Type": "application/json", "X-Panel-Secret": "test-panel-secret" };

// ---------------------------------------------------------------------------
// Auth & config
// ---------------------------------------------------------------------------

test("auth: login cookie, gating, same-origin guard, logout and public config", async () => {
  const panel = await startPanel();
  try {
    const health = await requestJson(`${panel.base}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.headers.get("cache-control"), "no-store");
    assert.equal(health.headers.get("x-content-type-options"), "nosniff");
    assert.equal(health.headers.get("x-frame-options"), "DENY");
    assert.equal(health.headers.get("x-powered-by"), null);
    assert.match(health.headers.get("content-security-policy") ?? "", /script-src 'self'/u);

    // Protected routes reject anonymous requests.
    const anonymous = await requestJson(`${panel.base}/api/threads`);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.code, "UNAUTHORIZED");

    const status0 = await requestJson(`${panel.base}/api/auth/status`);
    assert.deepEqual(status0.body, { authenticated: false });

    // Wrong or missing password.
    const bad = await requestJson(`${panel.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "nope" }),
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.code, "BAD_PASSWORD");
    assert.equal(bad.headers.getSetCookie().length, 0);

    const missing = await requestJson(`${panel.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(missing.status, 401);
    assert.equal(missing.body.code, "BAD_PASSWORD");

    // Correct password issues an HttpOnly, SameSite=Lax cookie.
    const { cookie, res: loginRes } = await login(panel.base);
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.body.ok, true);
    assert.match(cookie, /^oc_panel_session=[^;]+$/u);
    const setCookie = loginRes.headers.getSetCookie()[0];
    assert.match(setCookie, /HttpOnly/iu);
    assert.match(setCookie, /SameSite=Lax/iu);
    assert.match(setCookie, /Path=\//iu);
    assert.equal(/;\s*Secure/iu.test(setCookie), false);

    const status1 = await requestJson(`${panel.base}/api/auth/status`, { headers: { Cookie: cookie } });
    assert.deepEqual(status1.body, { authenticated: true });

    // Public config exposes limits/models but never secrets.
    const config = await requestJson<PanelConfig>(`${panel.base}/api/config`, { headers: { Cookie: cookie } });
    assert.equal(config.status, 200);
    assert.equal(config.body.bridgeMode, "mock");
    assert.deepEqual(config.body.repos, ["repo-a", "repo-b"]);
    assert.equal(config.body.defaultRepo, "repo-a");
    assert.equal(config.body.models.length, MODEL_CATALOG.length);
    assert.equal(config.body.limits.messageChars, 12000);
    assert.equal(config.body.limits.messageBytes, 16000);
    assert.equal(config.text.includes("test-panel-secret"), false);
    assert.equal(config.text.includes("test-password"), false);
    assert.equal(config.text.includes("test-session-secret"), false);

    // Same-origin mutation succeeds.
    const created = await requestJson<ThreadResponse>(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Hello there" }),
    });
    assert.equal(created.status, 201);
    assert.match(created.body.thread.id, /^thr_/u);
    assert.match(created.body.run.id, /^run_/u);
    assert.equal(created.body.thread.title, "Hello there");
    assert.equal(created.body.run.demo, true);

    // Cross-origin mutations are blocked even with a valid cookie.
    const evil = await requestJson(`${panel.base}/api/threads`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: "http://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Should be blocked" }),
    });
    assert.equal(evil.status, 403);
    assert.equal(evil.body.code, "BAD_ORIGIN");

    const evilDelete = await requestJson(`${panel.base}/api/threads/${created.body.thread.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "http://evil.example" },
    });
    assert.equal(evilDelete.status, 403);

    const badOrigin = await requestJson(`${panel.base}/api/threads`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: "null", "Content-Type": "application/json" },
      body: JSON.stringify({ message: "x" }),
    });
    assert.equal(badOrigin.status, 403);

    // Cross-origin reads (GET) are still allowed for the SPA to function, auth is cookie-based.
    const list = await requestJson<ThreadsResponse>(`${panel.base}/api/threads`, { headers: { Cookie: cookie, Origin: "http://evil.example" } });
    assert.equal(list.status, 200);

    // Unknown API route returns JSON 404.
    const notFound = await requestJson(`${panel.base}/api/nope`, { headers: { Cookie: cookie } });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.body.code, "NOT_FOUND");

    // Logout clears the cookie.
    const logout = await fetch(`${panel.base}/api/auth/logout`, { method: "POST", headers: { Cookie: cookie, Origin: panel.base } });
    assert.equal(logout.status, 200);
    const cleared = logout.headers.getSetCookie()[0];
    assert.match(cleared, /^oc_panel_session=;/u);
    assert.match(cleared, /Expires=Thu, 01 Jan 1970/iu);
    assert.match(cleared, /HttpOnly/iu);

    // Static placeholder is served when web/dist has not been built.
    const home = await fetch(`${panel.base}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Build the frontend/u);
  } finally {
    await panel.close();
    removeDir(panel.dataDir);
  }
});

test("login rate limiter returns 429 with Retry-After after repeated failures", async () => {
  const panel = await startPanel();
  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const res = await requestJson(`${panel.base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: `wrong-${attempt}` }),
      });
      assert.equal(res.status, 401, `attempt ${attempt + 1} should be rejected with 401`);
    }
    const blocked = await requestJson(`${panel.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-password" }),
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, "RATE_LIMITED");
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 600, `unexpected Retry-After: ${retryAfter}`);
  } finally {
    await panel.close();
    removeDir(panel.dataDir);
  }
});

// ---------------------------------------------------------------------------
// Mock bridge + SSE + persistence
// ---------------------------------------------------------------------------

test("mock bridge streams live events over SSE and threads persist across restarts", async () => {
  const panel = await startPanel();
  const dataDir = panel.dataDir;
  let second: Panel | undefined;
  try {
    const { cookie } = await login(panel.base);
    const settings = { repo: "repo-b", ref: "develop", agent: "plan" as const, model: MODEL_CATALOG[7].id, modelMode: "exact" as const, android: true };
    const created = await requestJson<ThreadResponse>(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Plan how to harden the prompt queue", settings }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.warning, undefined);
    const threadId = created.body.thread.id;
    const runId = created.body.run.id;
    assert.deepEqual(created.body.run.settings, settings);
    assert.equal(created.body.run.repo, "repo-b");
    assert.equal(created.body.run.agent, "plan");

    const sseRes = await fetch(`${panel.base}/api/threads/${threadId}/stream`, {
      headers: { Cookie: cookie, Accept: "text/event-stream" },
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/u);
    assert.equal(sseRes.headers.get("cache-control"), "no-cache, no-transform");

    let sawCompletedWithReport = false;
    let sawLog = false;
    const seen = await readSseUntil(
      sseRes,
      (frame) => {
        if (frame.event === "run" && frame.data.run?.state === "completed" && typeof frame.data.report === "string" && frame.data.report.length > 0) {
          sawCompletedWithReport = true;
        }
        if (frame.event === "log" && frame.data.runId === runId) sawLog = true;
        return sawCompletedWithReport && sawLog;
      },
      25_000,
    );

    // First frame is always a full snapshot.
    assert.equal(seen[0].event, "snapshot");
    assert.equal(seen[0].data.type, "snapshot");
    assert.equal(seen[0].data.thread.id, threadId);
    assert.equal(seen[0].data.thread.runs.length, 1);

    // Live event batches carry reasoning, text and tool events.
    const batches = seen.filter((frame) => frame.event === "events" && frame.data.runId === runId);
    assert.ok(batches.length >= 3, `expected live event batches, got ${batches.length}`);
    const liveEvents = batches.flatMap((frame) => frame.data.events as Array<Record<string, any>>);
    assert.ok(liveEvents.some((event) => event.type === "reasoning"));
    assert.ok(liveEvents.some((event) => event.type === "text"));
    assert.ok(liveEvents.some((event) => event.type === "tool_use" && event.part?.tool === "read"));
    assert.ok(liveEvents.some((event) => event.type === "tool_use" && event.part?.tool === "grep"));
    assert.ok(liveEvents.some((event) => event.type === "step_finish"));
    const reasoningText = liveEvents
      .filter((event) => event.type === "reasoning")
      .map((event) => String(event.part?.text ?? ""))
      .join("");
    assert.match(reasoningText, /local demo bridge/u);

    // Run events progress from running to completed with the final report attached.
    const runFrames = seen.filter((frame) => frame.event === "run");
    assert.ok(runFrames.some((frame) => frame.data.run?.state === "running"));
    const completedFrame = runFrames.find((frame) => frame.data.run?.state === "completed");
    assert.ok(completedFrame, "expected a completed run event");
    assert.match(completedFrame.data.report, /Demo run complete/u);
    assert.equal(completedFrame.data.run.modelUsed, MODEL_CATALOG[7].id);
    assert.ok(String(completedFrame.data.run.sessionId).startsWith("ses_demo_"));

    // Persisted run detail.
    const detail = await requestJson<RunResponse>(`${panel.base}/api/runs/${runId}`, { headers: { Cookie: cookie } });
    assert.equal(detail.status, 200);
    const run = detail.body.run;
    assert.equal(run.state, "completed");
    assert.match(run.report ?? "", /Demo run complete/u);
    assert.ok(run.events.length >= 10);
    assert.ok(run.events.some((event) => event.type === "reasoning"));
    assert.equal(run.attempts?.[0]?.model, MODEL_CATALOG[7].id);
    assert.equal(run.attempts?.[0]?.outcome, "answered");
    assert.equal(typeof run.durationMs, "number");
    assert.ok((run.durationMs ?? 0) >= 500);
    assert.equal(run.logAvailable, true);
    assert.equal(run.eventCount, run.events.length);

    // Lazy log fetch.
    const log = await requestJson<RunLogResponse>(`${panel.base}/api/runs/${runId}/log`, { headers: { Cookie: cookie } });
    assert.equal(log.status, 200);
    assert.equal(log.body.logAvailable, true);
    assert.match(log.body.log, /\[demo\]/u);
    assert.match(log.body.log, /agent=plan repo=repo-b ref=develop android=true/u);

    // Thread list and detail.
    const threads = await requestJson<ThreadsResponse>(`${panel.base}/api/threads`, { headers: { Cookie: cookie } });
    assert.equal(threads.body.threads.length, 1);
    assert.equal(threads.body.threads[0].id, threadId);
    assert.equal(threads.body.threads[0].activeRunId, undefined);
    assert.equal(threads.body.threads[0].lastState, "completed");
    assert.equal(threads.body.threads[0].runCount, 1);
    assert.equal(threads.body.threads[0].preview, "Plan how to harden the prompt queue");

    // Rename validation.
    const emptyTitle = await requestJson(`${panel.base}/api/threads/${threadId}`, {
      method: "PATCH",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ title: "   " }),
    });
    assert.equal(emptyTitle.status, 400);
    assert.equal(emptyTitle.body.code, "TITLE_REQUIRED");
    const longTitle = await requestJson(`${panel.base}/api/threads/${threadId}`, {
      method: "PATCH",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ title: "x".repeat(81) }),
    });
    assert.equal(longTitle.status, 400);
    assert.equal(longTitle.body.code, "TITLE_TOO_LONG");
    const renamed = await requestJson<{ thread: ThreadSummary }>(`${panel.base}/api/threads/${threadId}`, {
      method: "PATCH",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ title: "  Hardened   prompt queue  " }),
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.thread.title, "Hardened prompt queue");

    // Second turn on the same thread inherits nothing unexpected and streams to completion.
    const secondMsg = await requestJson<ThreadResponse>(`${panel.base}/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Now show the diff", settings: { ...settings, agent: "build", android: false } }),
    });
    assert.equal(secondMsg.status, 201);
    assert.equal(secondMsg.body.thread.id, threadId);
    assert.equal(secondMsg.body.thread.runCount, 2);
    const secondRunId = secondMsg.body.run.id;
    assert.notEqual(secondRunId, runId);
    assert.equal(secondMsg.body.run.agent, "build");
    const finished = await waitForRun(panel.base, cookie, secondRunId, (candidate) => candidate.state === "completed" && Boolean(candidate.report));
    assert.ok(finished.events.some((event) => event.type === "tool_use" && event.part?.tool === "edit"));

    // Restart the server against the same data directory.
    await panel.close();
    second = await startPanel({}, dataDir);
    const { cookie: cookie2 } = await login(second.base);

    const listAfter = await requestJson<ThreadsResponse>(`${second.base}/api/threads`, { headers: { Cookie: cookie2 } });
    assert.equal(listAfter.body.threads.length, 1);
    assert.equal(listAfter.body.threads[0].title, "Hardened prompt queue");
    assert.equal(listAfter.body.threads[0].runCount, 2);

    const detailAfter = await requestJson<{ thread: ThreadDetail }>(`${second.base}/api/threads/${threadId}`, { headers: { Cookie: cookie2 } });
    assert.equal(detailAfter.status, 200);
    assert.equal(detailAfter.body.thread.runs.length, 2);
    assert.equal(detailAfter.body.thread.runs[0].id, runId);
    assert.equal(detailAfter.body.thread.runs[0].state, "completed");
    assert.match(detailAfter.body.thread.runs[0].report ?? "", /Demo run complete/u);
    assert.equal(detailAfter.body.thread.runs[1].id, secondRunId);
    assert.equal(detailAfter.body.thread.runs[1].state, "completed");

    const logAfter = await requestJson<RunLogResponse>(`${second.base}/api/runs/${runId}/log`, { headers: { Cookie: cookie2 } });
    assert.equal(logAfter.body.logAvailable, true);
    assert.match(logAfter.body.log, /\[demo\]/u);

    // Delete the thread: it and its runs disappear.
    const deleted = await requestJson(`${second.base}/api/threads/${threadId}`, { method: "DELETE", headers: browserHeaders(second, cookie2) });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });
    const gone = await requestJson(`${second.base}/api/threads/${threadId}`, { headers: { Cookie: cookie2 } });
    assert.equal(gone.status, 404);
    assert.equal(gone.body.code, "THREAD_NOT_FOUND");
    const goneRun = await requestJson(`${second.base}/api/runs/${runId}`, { headers: { Cookie: cookie2 } });
    assert.equal(goneRun.status, 404);
    assert.equal(goneRun.body.code, "RUN_NOT_FOUND");
  } finally {
    await panel.close().catch(() => undefined);
    if (second) await second.close().catch(() => undefined);
    removeDir(dataDir);
  }
});

test("cancel stops an active mock run and delete is blocked while a run is active", async () => {
  const panel = await startPanel();
  try {
    const { cookie } = await login(panel.base);
    const created = await requestJson<ThreadResponse>(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Long running task" }),
    });
    assert.equal(created.status, 201);
    const threadId = created.body.thread.id;
    const runId = created.body.run.id;

    // An active run blocks another message and deleting the session.
    const busy = await requestJson(`${panel.base}/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Another" }),
    });
    assert.equal(busy.status, 409);
    assert.equal(busy.body.code, "RUN_ACTIVE");
    const blockedDelete = await requestJson(`${panel.base}/api/threads/${threadId}`, { method: "DELETE", headers: browserHeaders(panel, cookie) });
    assert.equal(blockedDelete.status, 409);
    assert.equal(blockedDelete.body.code, "RUN_ACTIVE");

    // Cancel the active run.
    const cancelled = await requestJson(`${panel.base}/api/runs/${runId}/cancel`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: "{}",
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.ok, true);
    const run = await requestJson<RunResponse>(`${panel.base}/api/runs/${runId}`, { headers: { Cookie: cookie } });
    assert.equal(run.body.run.state, "cancelled");
    assert.equal(run.body.run.error, "Cancelled from the panel.");
    assert.equal(run.body.run.cancelRequested, false);

    // Cancelling again is a conflict.
    const again = await requestJson(`${panel.base}/api/runs/${runId}/cancel`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: "{}",
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "RUN_NOT_ACTIVE");

    // The mock simulation stops emitting after cancellation.
    await new Promise((resolve) => setTimeout(resolve, 700));
    const after = await requestJson<RunResponse>(`${panel.base}/api/runs/${runId}`, { headers: { Cookie: cookie } });
    assert.equal(after.body.run.state, "cancelled");
    assert.equal(after.body.run.report, undefined);

    // Deleting now succeeds.
    const deleted = await requestJson(`${panel.base}/api/threads/${threadId}`, { method: "DELETE", headers: browserHeaders(panel, cookie) });
    assert.equal(deleted.status, 200);
  } finally {
    await panel.close();
    removeDir(panel.dataDir);
  }
});

// ---------------------------------------------------------------------------
// GitHub bridge mode with a fake GitHub API
// ---------------------------------------------------------------------------

test("github mode dispatches repository_dispatch, verifies callbacks and cancels via the Actions API", async () => {
  const fake = await startFakeGitHub();
  const panel = await startPanel(githubEnv(fake));
  try {
    const { cookie } = await login(panel.base);
    const config = await requestJson<PanelConfig>(`${panel.base}/api/config`, { headers: { Cookie: cookie } });
    assert.equal(config.body.bridgeMode, "github");
    assert.equal(config.body.hostRepoLabel, "acme/opencode-agent");
    assert.equal(config.body.workflowFile, "opencode-agent.yml");
    assert.equal(config.text.includes("ghp_test_token"), false);

    // 1) First message → repository_dispatch
    const settings = { repo: "repo-a", ref: "main", agent: "build" as const, model: "opencode/big-pickle", modelMode: "auto" as const, android: false };
    const first = await requestJson<ThreadResponse>(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Remember the secret word: MANGO", settings }),
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.warning, undefined);
    const threadId = first.body.thread.id;
    const run1 = first.body.run.id;
    assert.equal(first.body.run.state, "queued");
    assert.equal(first.body.run.demo, false);
    assert.equal(typeof first.body.run.dispatchedAt, "string");

    assert.equal(fake.state.dispatches.length, 1);
    const dispatch = fake.state.dispatches[0];
    assert.equal(dispatch.url, "/repos/acme/opencode-agent/dispatches");
    assert.equal(dispatch.headers.authorization, "Bearer ghp_test_token");
    assert.equal(dispatch.headers.accept, "application/vnd.github+json");
    assert.equal(dispatch.headers["content-type"], "application/json");
    assert.equal(dispatch.headers["x-github-api-version"], "2022-11-28");
    assert.equal(dispatch.headers["user-agent"], "opencode-web-panel");
    assert.equal(dispatch.body.event_type, "opencode-request");
    const p1 = dispatch.body.client_payload;
    assert.equal(p1.request, "Remember the secret word: MANGO");
    assert.equal(p1.context, "");
    assert.equal(p1.repo, "repo-a");
    assert.equal(p1.ref, "main");
    assert.equal(p1.model, config.body.autoModels.join(","));
    assert.equal(p1.model_mode, "auto");
    assert.equal(p1.agent, "build");
    assert.equal(p1.android, "false");
    assert.equal(p1.telegram_chat, "");
    assert.equal(p1.panel_run, run1);
    assert.equal(p1.session, "");
    assert.equal(p1.panel_url, "https://panel.example.com");
    assert.equal(Object.values(p1).every((value) => typeof value === "string"), true);

    // 2) Callbacks must present X-Panel-Secret; cookies and missing secrets are rejected.
    const noSecret = await requestJson(`${panel.base}/api/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: run1 }),
    });
    assert.equal(noSecret.status, 401);
    assert.equal(noSecret.body.code, "BAD_PANEL_SECRET");
    const wrongSecret = await requestJson(`${panel.base}/api/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Panel-Secret": "wrong" },
      body: JSON.stringify({ id: run1, state: "ok" }),
    });
    assert.equal(wrongSecret.status, 401);
    const cookieOnly = await requestJson(`${panel.base}/api/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ id: run1 }),
    });
    assert.equal(cookieOnly.status, 401);

    const unknownRun = await requestJson(`${panel.base}/api/status`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ id: "run_missing" }),
    });
    assert.equal(unknownRun.status, 404);
    assert.equal(unknownRun.body.code, "RUN_NOT_FOUND");
    const badRunId = await requestJson(`${panel.base}/api/status`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ id: 42 }),
    });
    assert.equal(badRunId.status, 400);
    assert.equal(badRunId.body.code, "RUN_ID_REQUIRED");

    // 3) Status + heartbeat callbacks.
    const status = await requestJson(`${panel.base}/api/status`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({
        id: run1,
        state: "running",
        phase: "model",
        model: "opencode/big-pickle",
        github_run_id: 4242,
        github_run_url: "https://github.com/acme/opencode-agent/actions/runs/4242",
      }),
    });
    assert.equal(status.status, 200);
    assert.deepEqual(status.body, { ok: true });

    const heartbeat = await requestJson(`${panel.base}/api/heartbeat`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ id: run1 }),
    });
    assert.equal(heartbeat.status, 200);
    assert.deepEqual(heartbeat.body, { ok: true });

    // 4) Event callback accepts both objects and raw JSON strings.
    const eventsRes = await requestJson(`${panel.base}/api/events`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({
        run: run1,
        events: [
          { type: "step_start", timestamp: 1, sessionID: "ses_gh_1", part: { type: "step-start", sessionID: "ses_gh_1", messageID: "msg_1" } },
          JSON.stringify({ type: "text", timestamp: 2, sessionID: "ses_gh_1", part: { type: "text", sessionID: "ses_gh_1", messageID: "msg_1", text: "Checking the repo." } }),
          {
            type: "tool_use",
            timestamp: 3,
            sessionID: "ses_gh_1",
            part: {
              type: "tool",
              tool: "bash",
              callID: "c1",
              state: { status: "completed", input: { command: "ls" }, output: "README.md\npackage.json", title: "ls", metadata: {}, time: { start: 1, end: 2 } },
            },
          },
        ],
      }),
    });
    assert.equal(eventsRes.status, 200);
    assert.deepEqual(eventsRes.body, { ok: true, accepted: 3 });

    const afterEvents = await requestJson<RunResponse>(`${panel.base}/api/runs/${run1}`, { headers: { Cookie: cookie } });
    const liveRun = afterEvents.body.run;
    assert.equal(liveRun.state, "running");
    assert.equal(liveRun.githubRunId, "4242");
    assert.equal(liveRun.githubRunUrl, "https://github.com/acme/opencode-agent/actions/runs/4242");
    assert.equal(liveRun.activeModel, "opencode/big-pickle");
    assert.equal(liveRun.sessionId, "ses_gh_1");
    assert.equal(liveRun.events.length, 3);
    assert.equal(liveRun.events[1].type, "text");
    assert.equal(typeof liveRun.startedAt, "string");
    assert.equal(typeof liveRun.lastHeartbeatAt, "string");

    const badEvents = await requestJson(`${panel.base}/api/events`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ run: run1, events: "nope" }),
    });
    assert.equal(badEvents.status, 400);
    assert.equal(badEvents.body.code, "EVENTS_INVALID");

    // 5) Cancel → GitHub Actions cancel API.
    const cancel = await requestJson(`${panel.base}/api/runs/${run1}/cancel`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: "{}",
    });
    assert.equal(cancel.status, 200);
    assert.deepEqual(cancel.body, { ok: true });
    assert.equal(fake.state.cancels.length, 1);
    assert.equal(fake.state.cancels[0].url, "/repos/acme/opencode-agent/actions/runs/4242/cancel");
    assert.equal(fake.state.cancels[0].headers.authorization, "Bearer ghp_test_token");

    const cancelledRun = await requestJson<RunResponse>(`${panel.base}/api/runs/${run1}`, { headers: { Cookie: cookie } });
    assert.equal(cancelledRun.body.run.state, "cancelled");
    assert.equal(cancelledRun.body.run.error, "Cancelled from the panel.");
    assert.equal(cancelledRun.body.run.cancelRequested, false);
    assert.equal(cancelledRun.body.run.finishedAt !== undefined, true);

    // 6) Late callbacks: report and events are ignored after cancel, the log is still stored.
    const lateReport = await requestJson(`${panel.base}/api/report`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ id: run1, state: "ok", report: "late report" }),
    });
    assert.deepEqual(lateReport.body, { ok: true, ignored: true });
    const lateEvents = await requestJson(`${panel.base}/api/events`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ run: run1, events: [{ type: "text", part: { text: "late" } }] }),
    });
    assert.deepEqual(lateEvents.body, { ok: true, ignored: true, accepted: 0 });
    const lateLog = await requestJson(`${panel.base}/api/log`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ id: run1, log: "[runner] cancelled" }),
    });
    assert.deepEqual(lateLog.body, { ok: true });

    const finalRun = await requestJson<RunResponse>(`${panel.base}/api/runs/${run1}`, { headers: { Cookie: cookie } });
    assert.equal(finalRun.body.run.state, "cancelled");
    assert.equal(finalRun.body.run.report, undefined);
    assert.equal(finalRun.body.run.events.length, 3);

    const logRes = await requestJson<RunLogResponse>(`${panel.base}/api/runs/${run1}/log`, { headers: { Cookie: cookie } });
    assert.deepEqual(logRes.body, { log: "[runner] cancelled", logAvailable: true });

    const badLog = await requestJson(`${panel.base}/api/log`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ id: run1, log: 123 }),
    });
    assert.equal(badLog.status, 400);
    assert.equal(badLog.body.code, "LOG_INVALID");
  } finally {
    await panel.close();
    await fake.close();
    removeDir(panel.dataDir);
  }
});

test("report callbacks backfill transcripts, context uses completed turns only and cancel can be deferred", async () => {
  const fake = await startFakeGitHub();
  const panel = await startPanel(githubEnv(fake));
  try {
    const { cookie } = await login(panel.base);

    // First turn.
    const created = await requestJson<ThreadResponse>(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({
        message: "Remember the secret word: MANGO",
        settings: { repo: "repo-b", ref: "feature/x", agent: "build", model: "opencode/big-pickle", modelMode: "exact", android: true },
      }),
    });
    assert.equal(created.status, 201);
    const threadId = created.body.thread.id;
    const run1 = created.body.run.id;
    const p1 = fake.state.dispatches.at(-1)!.body.client_payload;
    assert.equal(p1.model, "opencode/big-pickle");
    assert.equal(p1.model_mode, "exact");
    assert.equal(p1.android, "true");
    assert.equal(p1.ref, "feature/x");
    assert.equal(p1.repo, "repo-b");

    // Stream two live events first.
    const liveEvents = await requestJson(`${panel.base}/api/events`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({
        run: run1,
        events: [
          { type: "step_start", sessionID: "ses_live_1", part: { type: "step-start" } },
          { type: "text", timestamp: 10, part: { type: "text", text: "Partial live text" } },
        ],
      }),
    });
    assert.equal(liveEvents.status, 200);
    assert.equal(liveEvents.body.accepted, 2);

    // Subscribe before the report arrives to observe events.replace + run + log events.
    const sseRes = await fetch(`${panel.base}/api/threads/${threadId}/stream`, {
      headers: { Cookie: cookie, Accept: "text/event-stream" },
    });

    const transcript = [
      JSON.stringify({ type: "step_start", timestamp: 1, sessionID: "ses_gh_mango", part: { type: "step-start", sessionID: "ses_gh_mango" } }),
      JSON.stringify({ type: "reasoning", timestamp: 2, part: { type: "reasoning", text: "Need to remember MANGO." } }),
      JSON.stringify({ type: "text", timestamp: 3, part: { type: "text", text: "Noted: MANGO." } }),
      JSON.stringify({
        type: "step_finish",
        timestamp: 4,
        part: { type: "step-finish", reason: "stop", cost: 0.01, tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 0, write: 0 } } },
      }),
    ].join("\n");

    // Empty report → falls back to the transcript's assistant text; session comes from the transcript.
    const reportRes = await requestJson(`${panel.base}/api/report`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({
        id: run1,
        state: "ok",
        report: "",
        transcript,
        attempts: "opencode/big-pickle|answered|\n",
        duration: 3.5,
        model: "opencode/big-pickle",
        branch: "agent/abc123",
        pr: "https://github.com/acme/opencode-agent/pull/7",
        session: "",
        github_run_id: 5151,
        github_run_url: "https://github.com/acme/opencode-agent/actions/runs/5151",
      }),
    });
    assert.equal(reportRes.status, 200);
    assert.deepEqual(reportRes.body, { ok: true });

    const logRes = await requestJson(`${panel.base}/api/log`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ id: run1, log: "[runner] finished ok" }),
    });
    assert.deepEqual(logRes.body, { ok: true });

    const seen = await readSseUntil(
      sseRes,
      (frame, frames) => {
        return (
          frame.event === "log" &&
          frame.data.runId === run1 &&
          frames.some((item) => item.event === "events.replace") &&
          frames.some((item) => item.event === "run" && item.data.run?.id === run1 && item.data.run?.state === "completed")
        );
      },
      10_000,
    );
    assert.equal(seen[0].event, "snapshot");
    const replaced = seen.find((frame) => frame.event === "events.replace");
    assert.ok(replaced, "expected an events.replace frame");
    assert.equal(replaced.data.runId, run1);
    assert.equal(replaced.data.events.length, 4);
    assert.equal(replaced.data.events[1].type, "reasoning");
    const completedFrame = seen.find((frame) => frame.event === "run" && frame.data.run?.state === "completed" && frame.data.run?.id === run1);
    assert.ok(completedFrame, "expected a completed run frame");
    assert.equal(completedFrame.data.report, "Noted: MANGO.");

    const run1Detail = await requestJson<RunResponse>(`${panel.base}/api/runs/${run1}`, { headers: { Cookie: cookie } });
    const r1 = run1Detail.body.run;
    assert.equal(r1.state, "completed");
    assert.equal(r1.report, "Noted: MANGO.");
    assert.equal(r1.events.length, 4);
    assert.equal(r1.sessionId, "ses_gh_mango");
    assert.equal(r1.modelUsed, "opencode/big-pickle");
    assert.equal(r1.branch, "agent/abc123");
    assert.equal(r1.pr, "https://github.com/acme/opencode-agent/pull/7");
    assert.equal(r1.durationMs, 3500);
    assert.equal(r1.attempts?.length, 1);
    assert.equal(r1.attempts?.[0]?.outcome, "answered");
    assert.equal(r1.githubRunId, "5151");
    assert.equal(r1.githubRunUrl, "https://github.com/acme/opencode-agent/actions/runs/5151");
    assert.equal(Boolean(r1.eventsTruncated), false);

    // Second turn: inherits thread settings, dispatches with context from the completed turn only.
    const second = await requestJson<ThreadResponse>(`${panel.base}/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "What was the secret word?" }),
    });
    assert.equal(second.status, 201);
    const run2 = second.body.run.id;
    assert.equal(second.body.thread.runCount, 2);
    assert.equal(second.body.run.settings.repo, "repo-b");
    assert.equal(second.body.run.settings.modelMode, "exact");
    assert.equal(second.body.run.settings.android, true);
    const p2 = fake.state.dispatches.at(-1)!.body.client_payload;
    assert.equal(p2.request, "What was the secret word?");
    assert.equal(p2.panel_run, run2);
    assert.match(p2.context, /Remember the secret word: MANGO/u);
    assert.match(p2.context, /Noted: MANGO\./u);
    assert.equal(p2.context.includes("Partial live text"), false);
    assert.equal(p2.context.includes("What was the secret word?"), false);

    // Deferred cancel: the GitHub run id is unknown while queued.
    const cancelsBefore = fake.state.cancels.length;
    const deferred = await requestJson(`${panel.base}/api/runs/${run2}/cancel`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: "{}",
    });
    assert.equal(deferred.status, 202);
    assert.deepEqual(deferred.body, { ok: true, queued: true });
    assert.equal(fake.state.cancels.length, cancelsBefore);

    const queuedRun = await requestJson<RunResponse>(`${panel.base}/api/runs/${run2}`, { headers: { Cookie: cookie } });
    assert.equal(queuedRun.body.run.state, "queued");
    assert.equal(queuedRun.body.run.cancelRequested, true);

    const deferredAgain = await requestJson(`${panel.base}/api/runs/${run2}/cancel`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: "{}",
    });
    assert.equal(deferredAgain.status, 202);

    // Once the runner reports its GitHub run id, the cancel is sent automatically.
    const status = await requestJson(`${panel.base}/api/status`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({
        id: run2,
        state: "running",
        github_run_id: 6262,
        github_run_url: "https://github.com/acme/opencode-agent/actions/runs/6262",
      }),
    });
    assert.deepEqual(status.body, { ok: true });

    const run2Final = await waitForRun(panel.base, cookie, run2, (candidate) => candidate.state === "cancelled");
    assert.equal(run2Final.cancelRequested, false);
    assert.equal(fake.state.cancels.length, cancelsBefore + 1);
    assert.equal(fake.state.cancels.at(-1)!.url, "/repos/acme/opencode-agent/actions/runs/6262/cancel");

    // Third turn: context still only contains the completed first turn.
    const third = await requestJson<ThreadResponse>(`${panel.base}/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Third question" }),
    });
    assert.equal(third.status, 201);
    const p3 = fake.state.dispatches.at(-1)!.body.client_payload;
    assert.equal(p3.request, "Third question");
    assert.match(p3.context, /Remember the secret word: MANGO/u);
    assert.equal(p3.context.includes("What was the secret word?"), false);
    assert.equal(p3.context.includes("Third question"), false);
  } finally {
    await panel.close();
    await fake.close();
    removeDir(panel.dataDir);
  }
});

test("dispatch failures are surfaced, failure reports explain the run and message limits are enforced", async () => {
  const fake = await startFakeGitHub();
  const panel = await startPanel(githubEnv(fake));
  try {
    const { cookie } = await login(panel.base);

    // Input validation happens before any dispatch.
    const tooManyChars = await requestJson(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "a".repeat(12001) }),
    });
    assert.equal(tooManyChars.status, 400);
    assert.equal(tooManyChars.body.code, "MESSAGE_TOO_LONG");
    assert.match(tooManyChars.body.error, /characters/u);

    const tooManyBytes = await requestJson(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "م".repeat(9000) }),
    });
    assert.equal(tooManyBytes.status, 400);
    assert.equal(tooManyBytes.body.code, "MESSAGE_TOO_LONG");
    assert.match(tooManyBytes.body.error, /UTF-8 bytes/u);

    const blank = await requestJson(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "   " }),
    });
    assert.equal(blank.status, 400);
    assert.equal(blank.body.code, "MESSAGE_REQUIRED");

    const notString = await requestJson(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: 123 }),
    });
    assert.equal(notString.status, 400);
    assert.equal(notString.body.code, "MESSAGE_REQUIRED");

    const badJson = await requestJson(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: "{not json",
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.code, "BAD_JSON");

    assert.equal(fake.state.dispatches.length, 0);

    // GitHub 500 → thread is still created, run is failed and a warning is returned.
    fake.state.failNextDispatch = { status: 500, message: "boom" };
    const failed = await requestJson<ThreadResponse>(`${panel.base}/api/threads`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "First try" }),
    });
    assert.equal(failed.status, 201);
    assert.equal(failed.body.warning, "GitHub dispatch failed: 500 boom");
    assert.equal(failed.body.run.state, "failed");
    assert.equal(failed.body.run.error, "Dispatch failed: GitHub dispatch failed: 500 boom");
    assert.equal(typeof failed.body.run.finishedAt, "string");
    const threadId = failed.body.thread.id;
    assert.equal(failed.body.thread.activeRunId, undefined);

    // Friendly message for a rejected token.
    fake.state.failNextDispatch = { status: 401, message: "Bad credentials" };
    const unauthorized = await requestJson<ThreadResponse>(`${panel.base}/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Second try" }),
    });
    assert.equal(unauthorized.status, 201);
    assert.match(String(unauthorized.body.warning), /GitHub rejected the dispatch token \(401\)/u);
    assert.equal(unauthorized.body.run.state, "failed");

    // Following dispatch succeeds; a failed report becomes a failed run with a readable reason.
    const third = await requestJson<ThreadResponse>(`${panel.base}/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Third try" }),
    });
    assert.equal(third.status, 201);
    assert.equal(third.body.warning, undefined);
    assert.equal(third.body.run.state, "queued");
    const run3 = third.body.run.id;

    const failedReport = await requestJson(`${panel.base}/api/report`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({
        id: run3,
        state: "failed",
        report: "",
        transcript_path: "data/transcripts/run3.ndjson",
        transcript_bytes: 128,
        attempts: "m/a|refused|5\nm/b|refused|\n",
      }),
    });
    assert.equal(failedReport.status, 200);
    assert.deepEqual(failedReport.body, { ok: true });
    const run3Detail = (await requestJson<RunResponse>(`${panel.base}/api/runs/${run3}`, { headers: { Cookie: cookie } })).body.run;
    assert.equal(run3Detail.state, "failed");
    assert.equal(run3Detail.error, "All models refused the request. The free quota may be used up; try again in about 5 minutes.");
    assert.equal(run3Detail.attempts?.length, 2);
    assert.equal(run3Detail.attempts?.[0]?.waitMin, 5);
    assert.equal(run3Detail.attempts?.[1]?.waitMin, undefined);
    assert.equal(run3Detail.transcriptPath, "data/transcripts/run3.ndjson");
    assert.equal(run3Detail.transcriptBytes, 128);
    assert.equal(run3Detail.logAvailable, undefined);

    const noLogYet = await requestJson<RunLogResponse>(`${panel.base}/api/runs/${run3}/log`, { headers: { Cookie: cookie } });
    assert.deepEqual(noLogYet.body, { log: "", logAvailable: false });

    // Failed runs are left out of the conversation context for the next turn.
    const fourth = await requestJson<ThreadResponse>(`${panel.base}/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: browserHeaders(panel, cookie),
      body: JSON.stringify({ message: "Fourth try" }),
    });
    assert.equal(fourth.status, 201);
    const p4 = fake.state.dispatches.at(-1)!.body.client_payload;
    assert.equal(p4.request, "Fourth try");
    assert.equal(p4.context, "");
    const run4 = fourth.body.run.id;

    // Failure without an error_hint: the error event message wins.
    const errEvents = await requestJson(`${panel.base}/api/events`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ run: run4, events: [{ type: "error", error: { message: "model exploded" } }] }),
    });
    assert.equal(errEvents.body.accepted, 1);
    const errReport = await requestJson(`${panel.base}/api/report`, {
      method: "POST",
      headers: CALLBACK_HEADERS,
      body: JSON.stringify({ id: run4, state: "error", error_hint: "" }),
    });
    assert.deepEqual(errReport.body, { ok: true });
    const run4Detail = (await requestJson<RunResponse>(`${panel.base}/api/runs/${run4}`, { headers: { Cookie: cookie } })).body.run;
    assert.equal(run4Detail.state, "failed");
    assert.equal(run4Detail.error, "model exploded");
    assert.equal(run4Detail.report, "");
  } finally {
    await panel.close();
    await fake.close();
    removeDir(panel.dataDir);
  }
});
