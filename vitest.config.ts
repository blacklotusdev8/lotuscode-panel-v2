import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

/**
 * The fake GitHub lives here, in the Node side, and encodes GitHub's own rules:
 * - repository_dispatch only accepts an event_type the workflow listens for, and a client_payload
 *   with at most 10 properties (the real API answers 422 "No more than 10 properties are allowed").
 * - cancelling an Actions run answers 202.
 * A test that breaks either rule fails through the same path production would.
 */
async function fakeGitHub(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const body = await request.text();
  if (url.pathname.endsWith("/dispatches")) {
    let parsed: any = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      return new Response(JSON.stringify({ message: "Problems parsing JSON" }), { status: 400 });
    }
    if (parsed.event_type !== "opencode-request-v2") {
      return new Response(JSON.stringify({ message: `No event triggers defined in \`on.repository_dispatch\` for ${parsed.event_type}` }), {
        status: 422,
        headers: { "content-type": "application/json" },
      });
    }
    const keys = Object.keys(parsed.client_payload ?? {});
    if (keys.length > 10) {
      return new Response(JSON.stringify({ message: `No more than 10 properties are allowed; ${keys.length} were supplied.` }), {
        status: 422,
        headers: { "content-type": "application/json" },
      });
    }
    if (String(parsed.client_payload?.request ?? "").includes("will fail")) {
      return new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  }
  if (url.pathname.endsWith("/cancel")) return new Response(null, { status: 202 });
  return new Response(JSON.stringify({ message: `unexpected call to ${url.pathname}` }), { status: 500 });
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        outboundService: fakeGitHub,
        bindings: {
          PANEL_PASSWORD: "test-password",
          PANEL_SECRET: "test-panel-secret",
          SESSION_SECRET: "test-session-secret",
          GITHUB_DISPATCH_TOKEN: "test-github-token",
          // Two seconds, so the liveness test does not sleep for the production 90s window.
          SESSION_STALE_MS: "2",
        },
      },
    }),
  ],
  test: {},
});
