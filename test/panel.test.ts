import assert from "node:assert/strict";
import { SELF } from "cloudflare:test";
import { test } from "vitest";

const BASE = "https://panel.test";
const ORIGIN = BASE;
const PASSWORD = "test-password";
const PANEL_SECRET = "test-panel-secret";
const GITHUB = "https://api.github.com";
const REPO_PATH = "/repos/blacklotusdev8/lotuscode-runner";


interface Json {
  status: number;
  headers: Headers;
  body: any;
}

async function call(path: string, init: RequestInit = {}): Promise<Json> {
  const res = await SELF.fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    // leave as text
  }
  return { status: res.status, headers: res.headers, body };
}

function jsonInit(method: string, body: unknown, cookie?: string, origin = ORIGIN): RequestInit {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  return { method, headers, body: JSON.stringify(body) };
}

async function signIn(): Promise<string> {
  const res = await call("/api/auth/login", jsonInit("POST", { password: PASSWORD }));
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie") || "";
  assert.match(setCookie, /oc_panel_session=/u);
  assert.match(setCookie, /HttpOnly/u);
  assert.match(setCookie, /Secure/u);
  return setCookie.split(";")[0];
}

test("health, auth status, login, logout and public config", async () => {
  const health = await call("/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.runtime, "workers");

  const before = await call("/api/auth/status");
  assert.equal(before.body.authenticated, false);

  const bad = await call("/api/auth/login", jsonInit("POST", { password: "wrong" }));
  assert.equal(bad.status, 401);
  assert.equal(bad.body.code, "BAD_PASSWORD");

  const cookie = await signIn();
  const after = await call("/api/auth/status", { headers: { cookie } });
  assert.equal(after.body.authenticated, true);

  const config = await call("/api/config", { headers: { cookie } });
  assert.equal(config.status, 200);
  assert.equal(config.body.bridgeMode, "github");
  assert.equal(config.body.githubOwner, "blacklotusdev8");
  assert.equal(config.body.githubRepo, "lotuscode-runner");
  assert.equal(config.body.workflowFile, "opencode-agent-v2.yml");
  assert.deepEqual(config.body.repos, ["lotuscode-apps"]);
  assert.ok(Array.isArray(config.body.models) && config.body.models.length > 0);

  const logout = await call("/api/auth/logout", jsonInit("POST", {}, cookie));
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie") || "", /Max-Age=0/u);
});

test("the browser API is gated by the session and by same-origin writes", async () => {
  const unauth = await call("/api/threads");
  assert.equal(unauth.status, 401);
  assert.equal(unauth.body.code, "UNAUTHORIZED");

  const cookie = await signIn();
  const crossOrigin = await call("/api/threads", jsonInit("POST", { message: "hi" }, cookie, "https://evil.example"));
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.body.code, "BAD_ORIGIN");

  const empty = await call("/api/threads", jsonInit("POST", { message: "   " }, cookie));
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, "MESSAGE_REQUIRED");
});

test("creating a thread dispatches repository_dispatch with a payload GitHub accepts", async () => {
  const cookie = await signIn();
  const res = await call("/api/threads", jsonInit("POST", { message: "read the README and report" }, cookie));
  assert.equal(res.status, 201);
  assert.equal(res.body.run.state, "queued");
  assert.ok(res.body.thread.id.startsWith("thr_"));
  assert.ok(res.body.run.id.startsWith("run_"));

  // The fake GitHub answers 422 unless the event type is the one the workflow listens for and the
  // client_payload has at most 10 properties, so a queued run with a dispatchedAt timestamp means
  // both of those held. The exact payload shape is covered by the buildClientPayload unit test.
  assert.ok(res.body.run.dispatchedAt, "the run was never dispatched");
  assert.equal(res.body.run.error, undefined);
});

test("callbacks require the panel secret, stream events, and complete the run", async () => {
  const cookie = await signIn();
  const created = await call("/api/threads", jsonInit("POST", { message: "inspect the tree" }, cookie));
  const threadId = created.body.thread.id;
  const runId = created.body.run.id;

  const noSecret = await call("/api/status", jsonInit("POST", { id: runId, state: "running" }));
  assert.equal(noSecret.status, 401);
  assert.equal(noSecret.body.code, "BAD_PANEL_SECRET");

  const headers = { "content-type": "application/json", "x-panel-secret": PANEL_SECRET };
  const status = await SELF.fetch(`${BASE}/api/status`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: runId, state: "running", github_run_id: "12345", github_run_url: "https://github.com/x/y/actions/runs/12345", model: "opencode/hy4-flash-free" }),
  });
  assert.equal(status.status, 200);

  const events = await SELF.fetch(`${BASE}/api/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      run: runId,
      events: [
        { type: "reasoning", part: { text: "thinking" } },
        { type: "text", part: { text: "done" } },
      ],
    }),
  });
  assert.equal(events.status, 200);
  assert.equal((await events.json() as any).accepted, 2);

  const report = await SELF.fetch(`${BASE}/api/report`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: runId, state: "ok", report: "the tree is small", model: "opencode/hy4-flash-free", duration: 12 }),
  });
  assert.equal(report.status, 200);

  const log = await SELF.fetch(`${BASE}/api/log`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: runId, log: "panel start: 200\nchecked out abc" }),
  });
  assert.equal(log.status, 200);

  const run = await call(`/api/runs/${runId}`, { headers: { cookie } });
  assert.equal(run.body.run.state, "completed");
  assert.equal(run.body.run.githubRunId, "12345");
  assert.equal(run.body.run.report, "the tree is small");
  assert.equal(run.body.run.eventCount, 2);

  const logRes = await call(`/api/runs/${runId}/log`, { headers: { cookie } });
  assert.equal(logRes.body.logAvailable, true);
  assert.match(logRes.body.log, /checked out abc/u);

  const thread = await call(`/api/threads/${threadId}`, { headers: { cookie } });
  assert.equal(thread.body.thread.runs.length, 1);
  assert.equal(thread.body.thread.lastState, "completed");
});

test("the SSE stream opens with a snapshot and stays a stream", async () => {
  const cookie = await signIn();
  const created = await call("/api/threads", jsonInit("POST", { message: "stream please" }, cookie));
  const threadId = created.body.thread.id;

  const res = await SELF.fetch(`${BASE}/api/threads/${threadId}/stream`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/u);
  assert.equal(res.headers.get("x-accel-buffering"), "no");
  assert.ok(res.body, "no stream body");

  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";
  // The stream opens with the retry hint, then the snapshot frame, then 15s pings; read a few
  // chunks rather than assuming the snapshot shares a chunk with the retry line.
  for (let i = 0; i < 4 && !text.includes("event: snapshot"); i += 1) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value);
  }
  assert.match(text, /retry: 2000/u);
  assert.match(text, /event: snapshot/u);
  assert.match(text, new RegExp(threadId, "u"));
  await reader.cancel();
});

test("cancel calls the GitHub Actions cancel API and marks the run cancelled", async () => {
  const cookie = await signIn();
  const created = await call("/api/threads", jsonInit("POST", { message: "long job" }, cookie));
  const runId = created.body.run.id;

  // Before the runner reports its run id the panel queues the cancel instead of failing.
  const queued = await call(`/api/runs/${runId}/cancel`, jsonInit("POST", {}, cookie));
  assert.equal(queued.status, 202);
  assert.equal(queued.body.queued, true);

  // Once the workflow reports the GitHub run id, the deferred cancel fires.
  const headers = { "content-type": "application/json", "x-panel-secret": PANEL_SECRET };
  const status = await SELF.fetch(`${BASE}/api/status`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: runId, state: "running", github_run_id: "98765" }),
  });
  assert.equal(status.status, 200);

  await new Promise((resolve) => setTimeout(resolve, 50));
  const run = await call(`/api/runs/${runId}`, { headers: { cookie } });
  assert.equal(run.body.run.state, "cancelled");
  assert.equal(run.body.run.error, "Cancelled from the panel.");
});

test("dispatch failures surface on the run and the run closes as failed", async () => {
  const cookie = await signIn();
  const res = await call("/api/threads", jsonInit("POST", { message: "will fail" }, cookie));
  assert.equal(res.status, 201);
  assert.equal(res.body.run.state, "failed");
  assert.match(String(res.body.run.error), /Dispatch failed: GitHub refused the dispatch \(403\)/u);
  assert.match(String(res.body.warning), /403/u);
});

test("message limits are enforced", async () => {
  const cookie = await signIn();
  const long = "x".repeat(13000);
  const res = await call("/api/threads", jsonInit("POST", { message: long }, cookie));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "MESSAGE_TOO_LONG");
});
