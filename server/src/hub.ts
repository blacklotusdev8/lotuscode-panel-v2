import type { Request, Response } from "express";

interface SseClient {
  id: number;
  res: Response;
  ping: NodeJS.Timeout;
}

export class Hub {
  private clients = new Map<string, Map<number, SseClient>>();
  private nextClientId = 1;

  subscribe(req: Request, res: Response, threadId: string, snapshot: () => unknown): void {
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    res.write("retry: 2000\n\n");

    const id = this.nextClientId++;
    const ping = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        // cleaned up on close
      }
    }, 15_000);
    ping.unref?.();

    let bucket = this.clients.get(threadId);
    if (!bucket) {
      bucket = new Map();
      this.clients.set(threadId, bucket);
    }
    bucket.set(id, { id, res, ping });

    // Register first, then write a snapshot synchronously. Node runs this whole block before any
    // broadcast can interleave, so the client sees a consistent snapshot followed by live deltas.
    let payload: unknown;
    try {
      payload = snapshot();
    } catch {
      payload = null;
    }
    this.write(res, "snapshot", { type: "snapshot", thread: payload });

    const cleanup = () => {
      clearInterval(ping);
      const current = this.clients.get(threadId);
      if (current) {
        current.delete(id);
        if (current.size === 0) this.clients.delete(threadId);
      }
    };
    req.on("close", cleanup);
    req.on("aborted", cleanup);
    res.on("error", cleanup);
  }

  private write(res: Response, event: string, data: unknown): void {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // closed socket; cleanup happens through request events
    }
  }

  publish(threadId: string, event: string, data: Record<string, unknown>): void {
    const bucket = this.clients.get(threadId);
    if (!bucket) return;
    for (const client of bucket.values()) {
      this.write(client.res, event, { ...data, type: event });
    }
  }

  closeThread(threadId: string): void {
    const bucket = this.clients.get(threadId);
    if (!bucket) return;
    for (const client of bucket.values()) {
      clearInterval(client.ping);
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.clients.delete(threadId);
  }

  clientCount(): number {
    let total = 0;
    for (const bucket of this.clients.values()) total += bucket.size;
    return total;
  }

  closeAll(): void {
    for (const threadId of [...this.clients.keys()]) this.closeThread(threadId);
  }
}
