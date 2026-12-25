import assert from "node:assert/strict";
import { test } from "vitest";
import { MODEL_CATALOG } from "../src/lib/constants";
import { LoginLimiter, createSessionToken, verifySessionToken } from "../src/lib/auth";
import { defaultSettings, loadConfig, normalizeSettings, publicConfig, resolveModels } from "../src/config";
import { buildClientPayload, type DispatchRequest } from "../src/github";
import { autoTitle, previewOf, sanitizeHttpUrl, truncateBytes } from "../src/lib/util";

const baseEnv = {
  ALLOWED_REPOS: "lotuscode-apps",
  PANEL_PASSWORD: "panel-password",
  PANEL_SECRET: "panel-secret",
  SESSION_SECRET: "session-secret",
  GITHUB_REPO: "lotuscode-runner",
  GITHUB_DISPATCH_TOKEN: "dispatch-token",
} as any;

test("loadConfig requires the panel secrets and GitHub settings", () => {
  assert.throws(() => loadConfig({ ...baseEnv, PANEL_PASSWORD: "" }), /PANEL_PASSWORD/u);
  assert.throws(() => loadConfig({ ...baseEnv, PANEL_SECRET: "" }), /PANEL_SECRET/u);
  assert.throws(() => loadConfig({ ...baseEnv, SESSION_SECRET: "" }), /SESSION_SECRET/u);
  assert.throws(() => loadConfig({ ...baseEnv, GITHUB_REPO: "" }), /GITHUB_REPO/u);
  assert.throws(() => loadConfig({ ...baseEnv, GITHUB_DISPATCH_TOKEN: "" }), /GITHUB_DISPATCH_TOKEN/u);
  const config = loadConfig(baseEnv);
  assert.equal(config.bridgeMode, "github");
  assert.equal(config.defaultRepo, "lotuscode-apps");
  assert.equal(config.githubOwner, "blacklotusdev8");
});

test("loadConfig filters invalid AUTO_MODELS and DEFAULT_REPO values", () => {
  const config = loadConfig({
    ...baseEnv,
    ALLOWED_REPOS: "lotuscode-apps, opencode-sandbox",
    DEFAULT_REPO: "not-allowed",
    AUTO_MODELS: `${MODEL_CATALOG[0].id},not/a-real-model`,
  } as any);
  assert.deepEqual(config.repos, ["lotuscode-apps", "opencode-sandbox"]);
  assert.equal(config.defaultRepo, "lotuscode-apps");
  assert.deepEqual(config.autoModels, [MODEL_CATALOG[0].id]);
  assert.ok(config.warnings.some((warning) => warning.includes("DEFAULT_REPO")));
});

test("normalizeSettings rejects unknown repo, unsafe refs and unknown models", () => {
  const config = loadConfig(baseEnv);
  const settings = normalizeSettings(
    { repo: "evil-repo", ref: "../etc/passwd", model: "made-up", agent: "plan", modelMode: "exact", android: true },
    config,
  );
  assert.equal(settings.repo, config.defaultRepo);
  assert.equal(settings.ref, config.defaultRef);
  assert.equal(settings.model, config.defaultModel);
  assert.equal(settings.agent, "plan");
  assert.equal(settings.modelMode, "exact");
  assert.equal(settings.android, true);
});

test("publicConfig hides GitHub settings outside github mode", () => {
  const config = loadConfig({ ...baseEnv, BRIDGE_MODE: "mock" } as any);
  const shown = publicConfig(config);
  assert.equal(shown.bridgeMode, "mock");
  assert.equal(shown.githubOwner, undefined);
  assert.equal(shown.githubRepo, undefined);
  assert.equal(shown.workflowFile, undefined);
  assert.equal(shown.repos.length > 0, true);
});

test("resolveModels walks the auto list or pins the chosen model", () => {
  const config = loadConfig({ ...baseEnv, AUTO_MODELS: `${MODEL_CATALOG[1].id},${MODEL_CATALOG[2].id}` } as any);
  const settings = { ...defaultSettings(config), modelMode: "auto" as const };
  assert.equal(resolveModels(settings, config), `${MODEL_CATALOG[1].id},${MODEL_CATALOG[2].id}`);
  const exact = { ...settings, modelMode: "exact" as const, model: MODEL_CATALOG[3].id };
  assert.equal(resolveModels(exact, config), MODEL_CATALOG[3].id);
});

test("buildClientPayload stays within GitHub's 10-property client_payload cap", () => {
  const config = loadConfig({ ...baseEnv, PUBLIC_URL: "https://panel.example.com" } as any);
  const request: DispatchRequest = {
    runId: "run_abc",
    threadId: "thr_abc",
    request: "do the thing",
    context: "earlier turns",
    resolvedModel: MODEL_CATALOG[0].id,
    settings: { ...defaultSettings(config), android: true },
  };
  const payload = buildClientPayload(request, config);
  // GitHub rejects repository_dispatch with 422 "No more than 10 properties are allowed".
  assert.ok(Object.keys(payload).length <= 10, `payload has ${Object.keys(payload).length} properties`);
  assert.equal(payload.request, "do the thing");
  assert.equal(payload.context, "earlier turns");
  assert.equal(payload.panel_run, "run_abc");
  assert.equal(payload.panel_url, "https://panel.example.com");
  assert.equal(payload.repo, config.defaultRepo);
  assert.equal(payload.android, "true");
  assert.equal(payload.model, MODEL_CATALOG[0].id);
});

test("session tokens verify signature and expiry", () => {
  const now = 1_700_000_000_000;
  const { token } = createSessionToken("secret", 60_000, now);
  assert.equal(verifySessionToken(token, "secret", now + 1), true);
  assert.equal(verifySessionToken(token, "other-secret", now + 1), false);
  assert.equal(verifySessionToken(token, "secret", now + 61_000), false);
  assert.equal(verifySessionToken(undefined, "secret", now), false);
  assert.equal(verifySessionToken("garbage", "secret", now), false);
});

test("LoginLimiter blocks after repeated failures and recovers after the window", () => {
  const limiter = new LoginLimiter(2, 60_000);
  const now = 1_700_000_000_000;
  assert.equal(limiter.check("ip", now).allowed, true);
  limiter.recordFailure("ip", now);
  limiter.recordFailure("ip", now);
  const blocked = limiter.check("ip", now);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec > 0);
  assert.equal(limiter.check("ip", now + 61_000).allowed, true);
  assert.equal(limiter.check("other-ip", now).allowed, true);
});

test("util helpers sanitize links, truncate UTF-8 and title messages", () => {
  assert.equal(sanitizeHttpUrl("https://github.com/x/y"), "https://github.com/x/y");
  assert.equal(sanitizeHttpUrl("javascript:alert(1)"), undefined);
  assert.equal(sanitizeHttpUrl("not a url"), undefined);
  const long = "é".repeat(10);
  assert.ok(truncateBytes(long, 5).length <= 5);
  assert.equal(autoTitle("  Fix   the   parser  "), "Fix the parser");
  assert.ok(previewOf("x".repeat(400)).length <= 180);
});
