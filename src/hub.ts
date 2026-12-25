export interface SseClient {
  send: (event: string, data: Record<string, unknown>) => void;
  close: () => void;
}

/**
 * SSE fan-out inside the Durable Object.
 *
 * The Node version wrote to express `res` objects. Here each subscriber owns a ReadableStream that
 * the DO keeps a controller for, which is the Workers equivalent: the response is returned
 * immediately and events are pushed as they arrive.
 */
export class Hub {
  private clients = new Map<string, Set<SseClient>>();

  subscribe(threadId: string, snapshot: () => unknown): Response {
    const encoder = new TextEncoder();
    let client: SseClient | undefined;
    let closed = false;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (chunk: string): void => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            closed = true;
          }
        };
        write("retry: 2000\n\n");
        let payload: unknown;
        try {
          payload = snapshot();
        } catch {
          payload = null;
        }
        write(`event: snapshot\ndata: ${JSON.stringify({ type: "snapshot", thread: payload })}\n\n`);

        const ping = setInterval(() => write(": ping\n\n"), 15_000);
        client = {
          send: (event, data) => write(`event: ${event}\ndata: ${JSON.stringify({ ...data, type: event })}\n\n`),
          close: () => {
            closed = true;
            clearInterval(ping);
            try {
              controller.close();
            } catch {
              // already closed
            }
          },
        };
        let bucket = this.clients.get(threadId);
        if (!bucket) {
          bucket = new Set();
          this.clients.set(threadId, bucket);
        }
        bucket.add(client);
      },
      cancel: () => {
        if (client) {
          const bucket = this.clients.get(threadId);
          bucket?.delete(client);
          if (bucket && bucket.size === 0) this.clients.delete(threadId);
          client.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
        "cdn-cgi-buffer": "off",
      },
    });
  }

  publish(threadId: string, event: string, data: Record<string, unknown>): void {
    const bucket = this.clients.get(threadId);
    if (!bucket) return;
    for (const client of bucket) client.send(event, data);
  }

  closeThread(threadId: string): void {
    const bucket = this.clients.get(threadId);
    if (!bucket) return;
    for (const client of bucket) client.close();
    this.clients.delete(threadId);
  }

  closeAll(): void {
    for (const threadId of [...this.clients.keys()]) this.closeThread(threadId);
  }

  clientCount(): number {
    let total = 0;
    for (const bucket of this.clients.values()) total += bucket.size;
    return total;
  }
}
