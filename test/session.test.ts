import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { PANEL_OBJECT_NAME } from "../src/index";

/**
 * A session is only reused while its runner keeps signalling. A job cancelled from the GitHub UI, or a
 * runner that crashes, leaves an "open" session that will never answer; the panel must mark it dead and
 * let the next message start a fresh one instead of queueing into a corpse.
 */
async function login(): Promise<string> {
  const response = await SELF.fetch("https://panel.test/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://panel.test" },
    body: JSON.stringify({ password: "test-password" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie") || "";
  return cookie.split(";")[0];
}

describe("session liveness", () => {
  it("pins the Durable Object name so a deploy cannot orphan the panel", () => {
    expect(PANEL_OBJECT_NAME).toBe("panel-sessions");
  });

  it("reaps a session whose runner went silent and starts a new one on the next message", async () => {
    const cookie = await login();
    const created = await SELF.fetch("https://panel.test/api/threads", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://panel.test", cookie },
      body: JSON.stringify({ message: "first turn" }),
    });
    expect(created.status).toBe(201);
    const first = (await created.json()) as any;
    expect(first.session?.state).toBe("open");
    const threadId = first.thread.id as string;

    // The runner is alive right after dispatch: a second message rides the same session.
    const queued = await SELF.fetch(`https://panel.test/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://panel.test", cookie },
      body: JSON.stringify({ message: "second turn" }),
    });
    expect(queued.status).toBe(201);
    expect(((await queued.json()) as any).session.id).toBe(first.session.id);

    // Now the runner dies without telling the panel. Past the stale window the session is a corpse.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const thread = await SELF.fetch(`https://panel.test/api/threads/${threadId}`, { headers: { cookie } });
    const detail = (await thread.json()) as any;
    expect(detail.session.state).toBe("dead");
    expect(String(detail.session.reason)).toContain("stopped answering");
    const stuck = detail.thread.runs.map((run: any) => run.state);
    expect(stuck).not.toContain("queued");
    expect(stuck).not.toContain("running");

    // A new message opens a new session instead of queueing into the dead one.
    const after = await SELF.fetch(`https://panel.test/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://panel.test", cookie },
      body: JSON.stringify({ message: "third turn" }),
    });
    expect(after.status).toBe(201);
    const next = (await after.json()) as any;
    expect(next.session.id).not.toBe(first.session.id);
    expect(next.session.state).toBe("open");
  });
});
