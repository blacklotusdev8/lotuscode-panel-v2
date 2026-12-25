import type {
  PanelConfig,
  RunLogResponse,
  RunSettings,
  ThreadDetail,
  ThreadDetailResponse,
  ThreadResponse,
  ThreadsResponse,
  ThreadSummary,
} from "@shared/types";

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Could not reach the panel server. Check your connection and try again.", "NETWORK");
  }

  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const payload = (data ?? {}) as { error?: unknown; code?: unknown };
    const message = typeof payload.error === "string" && payload.error ? payload.error : `Request failed (${response.status}).`;
    const code = typeof payload.code === "string" ? payload.code : undefined;
    throw new ApiError(response.status, message, code);
  }

  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  authStatus: () => request<{ authenticated: boolean }>("GET", "/api/auth/status"),
  login: (password: string) => request<{ ok: boolean; expiresAt: string }>("POST", "/api/auth/login", { password }),
  logout: () => request<{ ok: boolean }>("POST", "/api/auth/logout"),
  config: () => request<PanelConfig>("GET", "/api/config"),
  threads: () => request<ThreadsResponse>("GET", "/api/threads"),
  createThread: (message: string, settings: RunSettings) =>
    request<ThreadResponse>("POST", "/api/threads", { message, settings }),
  thread: (id: string) => request<ThreadDetailResponse>("GET", `/api/threads/${enc(id)}`),
  renameThread: (id: string, title: string) =>
    request<{ thread: ThreadSummary }>("PATCH", `/api/threads/${enc(id)}`, { title }),
  deleteThread: (id: string) => request<{ ok: boolean }>("DELETE", `/api/threads/${enc(id)}`),
  sendMessage: (id: string, message: string, settings: RunSettings) =>
    request<ThreadResponse>("POST", `/api/threads/${enc(id)}/messages`, { message, settings }),
  runLog: (id: string) => request<RunLogResponse>("GET", `/api/runs/${enc(id)}/log`),
  cancelRun: (id: string) =>
    request<{ ok: boolean; queued?: boolean; alreadyFinished?: boolean }>("POST", `/api/runs/${enc(id)}/cancel`),
};

export function isThreadDetail(value: unknown): value is ThreadDetail {
  return typeof value === "object" && value !== null && Array.isArray((value as ThreadDetail).runs);
}
