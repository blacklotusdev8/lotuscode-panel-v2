import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MODEL_CATALOG } from "../../shared/constants";
import { LoginLimiter, createSessionToken, verifySessionToken } from "../src/auth";
import { loadConfig, normalizeSettings, publicConfig, resolveModels } from "../src/config";
import { buildClientPayload, type DispatchRequest } from "../src/github";
import { Store } from "../src/store";
import { autoTitle, previewOf, sanitizeHttpUrl, truncateBytes } from "../src/util";

function configFrom(extra: Record<string, string> = {}) {
  return loadConfig({
    NODE_ENV: "test",
    BRIDGE_MODE: "mock",
    PANEL_PASSWORD: "pass",
    PANEL_SECRET: "secret",
    SESSION_SECRET: "session",
    DATA_DIR: path.join(os.tmpdir(), "oc-panel-config-test"),
    ALLOWED_REPOS: "repo-a,repo-b",
    ...extra,
  } as NodeJS.ProcessEnv);
}

test("loadConfig requires secrets and GitHub settings in production", () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: "production", PANEL_SECRET: "s", SESSION_SECRET: "x", DATA_DIR: "d" } as NodeJS.ProcessEnv),
    /PANEL_PASSWORD is required/,
  );
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: "production",
        PANEL_PASSWORD: "p",
        PANEL_SECRET: "s",
        SESSION_SECRET: "x",
        DATA_DIR: "d",
        BRIDGE_MODE: "github",
      } as NodeJS.ProcessEnv),
    /requires GITHUB_REPO and GITHUB_DISPATCH_TOKEN/,
  );
  assert.throws(() => loadConfig({ BRIDGE_MODE: "invalid" } as NodeJS.ProcessEnv), /BRIDGE_MODE must be/);
});

test("loadConfig defaults by environment", () => {
  const dev = loadConfig({ NODE_ENV: "development", DATA_DIR: "d" } as NodeJS.ProcessEnv);
  assert.equal(dev.bridgeMode, "mock");
  assert.equal(dev.panelPassword, "opencode");
  assert.equal(dev.panelSecret, "dev-panel-secret");
  assert.ok(dev.warnings.some((warning) => warning.includes("PANEL_PASSWORD")));
  assert.ok(dev.warnings.some((warning) => warning.includes("SESSION_SECRET")));

  const prod = loadConfig({
    NODE_ENV: "production",
    DATA_DIR: "d",
    PANEL_PASSWORD: "p",
    PANEL_SECRET: "s",
    GITHUB_REPO: "repo-a",
    GITHUB_DISPATCH_TOKEN: "tok",
    ALLOWED_REPOS: "repo-a",
  } as NodeJS.ProcessEnv);
  assert.equal(prod.bridgeMode, "github");
});

test("normalizeSettings rejects unknown repo, unsafe refs and unknown models", () => {
  const config = configFrom({ DEFAULT_REPO: "repo-b", DEFAULT_REF: "develop", ALLOWED_REPOS: "repo-a,repo-b" });
  const defaults = normalizeSettings(undefined, config);
  assert.deepEqual(defaults, { repo: "repo-b", ref: "develop", agent: "build", model: MODEL_CATALOG[0].id, modelMode: "auto", android: false });

  const bad = normalizeSettings(
    { repo: "evil/repo", ref: "../main", agent: "admin", model: "nope/model", modelMode: "wild", android: "yes" },
    config,
  );
  assert.deepEqual(bad, defaults);

  const good = normalizeSettings(
    { repo: "repo-a", ref: " feature/login-1.0 ", agent: "plan", model: "opencode/big-pickle", modelMode: "exact", android: true },
    config,
  );
  assert.deepEqual(good, {
    repo: "repo-a",
    ref: "feature/login-1.0",
    agent: "plan",
    model: "opencode/big-pickle",
    modelMode: "exact",
    android: true,
  });
  assert.equal(normalizeSettings({ ref: "a..b" }, config).ref, "develop");
  assert.equal(resolveModels(good, config), "opencode/big-pickle");
  assert.equal(resolveModels(defaults, config), config.autoModels.join(","));
});

test("loadConfig filters invalid AUTO_MODELS and DEFAULT_REPO values", () => {
  const config = configFrom({
    AUTO_MODELS: "opencode/big-pickle,not/a-model,opencode/iceman-free",
    DEFAULT_REPO: "not-allowed",
  });
  assert.deepEqual(config.autoModels, ["opencode/big-pickle", "opencode/iceman-free"]);
  assert.equal(config.defaultRepo, "repo-a");
  assert.ok(config.warnings.some((warning) => warning.includes("AUTO_MODELS")));
  assert.ok(config.warnings.some((warning) => warning.includes("DEFAULT_REPO")));
});

test("publicConfig hides GitHub settings in mock mode", () => {
  const mock = publicConfig(configFrom());
  assert.equal(mock.bridgeMode, "mock");
  assert.equal(mock.githubRepo, undefined);
  assert.equal(mock.hostRepoLabel, undefined);
  assert.equal(mock.models.length, 10);
  assert.equal(mock.agents.length, 2);

  const github = publicConfig(
    configFrom({
      BRIDGE_MODE: "github",
      GITHUB_OWNER: "acme",
      GITHUB_REPO: "repo-a",
      GITHUB_DISPATCH_TOKEN: "secret-token",
      PUBLIC_URL: "https://panel.example.com/",
    }),
  );
  assert.equal(github.bridgeMode, "github");
  assert.equal(github.githubOwner, "acme");
  assert.equal(github.githubRepo, "repo-a");
  assert.equal(github.hostRepoLabel, "acme/repo-a");
  assert.equal(JSON.stringify(github).includes("secret-token"), false);
});

test("buildClientPayload carries request, context and settings for repository_dispatch", () => {
  const config = configFrom({
    BRIDGE_MODE: "github",
    GITHUB_OWNER: "acme",
    GITHUB_REPO: "repo-a",
    GITHUB_DISPATCH_TOKEN: "tok",
    PUBLIC_URL: "https://panel.example.com/",
  });
  const request: DispatchRequest = {
    runId: "run_abc",
    threadId: "thr_abc",
    request: "Fix the bug",
    context: "User: hi\nAssistant: hello",
    resolvedModel: "opencode/a,opencode/b",
    settings: { repo: "repo-b", ref: "feature/x", agent: "plan", model: "opencode/a", modelMode: "auto", android: true },
  };
  const payload = buildClientPayload(request, config);
  assert.deepEqual(payload, {
    request: "Fix the bug",
    context: "User: hi\nAssistant: hello",
    repo: "repo-b",
    ref: "feature/x",
    model: "opencode/a,opencode/b",
    model_mode: "auto",
    agent: "plan",
    android: "true",
    telegram_chat: "",
    panel_run: "run_abc",
    session: "",
    panel_url: "https://panel.example.com",
  });
  assert.equal(Object.values(payload).every((value) => typeof value === "string"), true);
});

test("session tokens verify signature and expiry", () => {
  const secret = "s3cret";
  const now = 1_800_000_000_000;
  const { token, expiresAt } = createSessionToken(secret, 60_000, now);
  assert.equal(verifySessionToken(token, secret, now + 10_000), true);
  assert.equal(verifySessionToken(token, "other-secret", now + 10_000), false);
  assert.equal(verifySessionToken(token, secret, expiresAt + 1), false);
  assert.equal(verifySessionToken(token.replace(/.$/u, "x"), secret, now + 10_000), false);
  assert.equal(verifySessionToken(undefined, secret, now + 10_000), false);
  assert.equal(verifySessionToken("not-a-token", secret, now + 10_000), false);
});

test("LoginLimiter blocks after repeated failures and recovers after the window", () => {
  const limiter = new LoginLimiter(2, 1_000);
  assert.equal(limiter.check("ip", 0).allowed, true);
  limiter.recordFailure("ip", 0);
  limiter.recordFailure("ip", 10);
  const blocked = limiter.check("ip", 100);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSec, 1);
  assert.equal(limiter.check("other-ip", 100).allowed, true);
  assert.equal(limiter.check("ip", 1_001).allowed, true);
  limiter.recordFailure("ip", 1_001);
  limiter.recordFailure("ip", 1_002);
  limiter.reset("ip");
  assert.equal(limiter.check("ip", 1_003).allowed, true);
});

test("store builds conversation context only from completed runs", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-panel-store-test-"));
  try {
    const config = configFrom({ DATA_DIR: dataDir });
    const store = new Store(config);
    const settings = normalizeSettings(undefined, config);
    const thread = store.createThread(settings, "First question about the parser and its edge cases");
    assert.equal(thread.title, "First question about the parser and its edge cases");
    const run1 = store.createRun(thread, "First question", settings);
    store.finalizeRun(run1.id, { state: "completed", report: "First answer" });
    const run2 = store.createRun(thread, "Second question", settings);
    store.finalizeRun(run2.id, { state: "failed", error: "nope" });
    const run3 = store.createRun(thread, "Third question", settings);
    store.finalizeRun(run3.id, { state: "cancelled" });
    const run4 = store.createRun(thread, "Fourth question", settings);
    store.finalizeRun(run4.id, { state: "completed", report: "Fourth answer" });
    const context = store.buildContext(thread.id);
    assert.ok(context.includes("First question"));
    assert.ok(context.includes("First answer"));
    assert.ok(context.includes("Fourth question"));
    assert.ok(context.includes("Fourth answer"));
    assert.equal(context.includes("Second question"), false);
    assert.equal(context.includes("Third question"), false);
    assert.ok(context.indexOf("First question") < context.indexOf("Fourth question"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("util helpers sanitize links, truncate UTF-8 and title messages", () => {
  assert.equal(sanitizeHttpUrl("https://github.com/acme/repo/pull/1"), "https://github.com/acme/repo/pull/1");
  assert.equal(sanitizeHttpUrl("javascript:alert(1)"), undefined);
  assert.equal(sanitizeHttpUrl("http://example.com/x"), "http://example.com/x");
  assert.equal(sanitizeHttpUrl("not a url"), undefined);
  assert.equal(sanitizeHttpUrl(42), undefined);

  const arabic = "مرحبا بالعالم";
  const cut = truncateBytes(arabic, 5);
  assert.ok(Buffer.byteLength(cut, "utf8") <= 5);
  assert.equal(cut.includes("\uFFFD"), false);
  assert.equal(truncateBytes("short", 100), "short");

  assert.equal(autoTitle("  ```js\ncode\n```\n# Fix   the **bug**  "), "Fix the bug");
  assert.equal(autoTitle("   "), "New session");
  assert.ok(Array.from(autoTitle("x".repeat(100))).length <= 59);
  assert.ok(autoTitle("x".repeat(100)).endsWith("…"));
  assert.equal(previewOf(" a\n\n b   c "), "a b c");
});
