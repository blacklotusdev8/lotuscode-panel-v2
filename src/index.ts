import { PanelDO } from "./panel";
import type { Env } from "./config";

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
      const id = env.PANEL.idFromName("panel-sessions");
      return env.PANEL.get(id).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
