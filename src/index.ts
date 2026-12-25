import { PanelDO } from "./panel";
import type { Env } from "./config";

/**
 * The Durable Object id every panel request is routed to. This string is the panel's storage identity:
 * every thread, run, event and session lives under it, so changing it does not "move" the panel, it
 * starts an empty one and orphans everything in the old object. Keep it pinned - a deploy must never
 * change it, and a test asserts the exact value so a change has to be deliberate.
 */
export const PANEL_OBJECT_NAME = "panel-sessions";

export { PanelDO };

/**
 * Worker entry.
 *
 * /api/* is answered by one Durable Object (idFromName("panel")): it is the single instance that owns
 * sessions, runs, the event log and the open SSE streams, which is exactly the assumption the Express
 * server made about itself. Everything else is the built React app from web/dist, with the SPA
 * fallback handled by the assets binding.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return new Response(JSON.stringify({ ok: true, version: "1.1.0-session", time: new Date().toISOString(), runtime: "workers" }), {
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (url.pathname.startsWith("/api/")) {
      const id = env.PANEL.idFromName(PANEL_OBJECT_NAME);
      return env.PANEL.get(id).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
