import type { RunSettings } from "./lib/types";
import type { AppConfig } from "./config";
import type { RunRecord } from "./store";
import { stripTrailingSlash } from "./lib/util";

export interface DispatchRequest {
  runId: string;
  sessionId?: string;
  threadId: string;
  request: string;
  context: string;
  settings: RunSettings;
  resolvedModel: string;
}

export interface Bridge {
  readonly mode: "github" | "mock";
  dispatch(request: DispatchRequest): Promise<void>;
  cancel(run: RunRecord): Promise<void>;
  shutdown(): void;
}

export class BridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeError";
  }
}

export function buildClientPayload(request: DispatchRequest, config: AppConfig): Record<string, string> {
  const { settings } = request;
  // GitHub caps repository_dispatch client_payload at 10 properties (422 above that). This is exactly
  // 10: model_mode was folded away because a single model id is already "exact", and telegram_chat
  // falls back to vars.TELEGRAM_CHAT_ID. Add a field here and you must remove one.
  return {
    request: request.request,
    context: request.context,
    repo: settings.repo,
    ref: settings.ref,
    model: request.resolvedModel,
    agent: settings.agent,
    android: settings.android ? "true" : "false",
    panel_run: request.runId,
    panel_url: config.publicUrl || "",
    session: request.sessionId || "",
  };
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "opencode-web-panel",
  };
}

async function readGithubError(response: Response): Promise<string> {
  let detail = "";
  try {
    const text = await response.text();
    if (text) {
      try {
        const parsed = JSON.parse(text) as { message?: string; errors?: Array<{ message?: string; code?: string; field?: string }> };
        const extras = Array.isArray(parsed.errors)
          ? parsed.errors
              .map((item) => item.message || [item.field, item.code].filter(Boolean).join(": "))
              .filter(Boolean)
              .join("; ")
          : "";
        detail = [parsed.message, extras].filter(Boolean).join(" — ");
      } catch {
        detail = text.slice(0, 300);
      }
    }
  } catch {
    // ignore body read failures
  }
  return detail ? `${response.status} ${detail}` : `HTTP ${response.status}`;
}

function friendlyGithubDispatchError(status: number, detail: string, config: AppConfig): string {
  const repo = `${config.githubOwner}/${config.githubRepo}`;
  if (status === 401) return "GitHub rejected the dispatch token (401). Check GITHUB_DISPATCH_TOKEN.";
  if (status === 403) return `GitHub refused the dispatch (403): ${detail}. The token needs write access to ${repo}.`;
  if (status === 404) return `GitHub could not find ${repo} (404). Check GITHUB_OWNER, GITHUB_REPO and the token's repository access.`;
  if (status === 422) return `GitHub rejected the dispatch payload (422): ${detail}`;
  return `GitHub dispatch failed: ${detail}`;
}

export class GitHubBridge implements Bridge {
  readonly mode = "github" as const;

  constructor(private readonly config: AppConfig) {}

  async dispatch(request: DispatchRequest): Promise<void> {
    if (!this.config.publicUrl && !this.config.isProduction) {
      // The workflow can still use the PANEL_URL repository variable; nothing else to do here.
    }
    const payload = buildClientPayload(request, this.config);
    const url = `${this.config.githubApiUrl}/repos/${encodeURIComponent(this.config.githubOwner)}/${encodeURIComponent(this.config.githubRepo)}/dispatches`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: githubHeaders(this.config.githubToken),
        body: JSON.stringify({ event_type: "opencode-request-v2", client_payload: payload }),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (error) {
      throw new BridgeError(`Could not reach GitHub: ${(error as Error).message}`);
    }
    if (!response.ok) {
      const detail = await readGithubError(response);
      throw new BridgeError(friendlyGithubDispatchError(response.status, detail, this.config));
    }
  }

  async cancel(run: RunRecord): Promise<void> {
    const runId = run.githubRunId;
    if (!runId) {
      throw new BridgeError("The GitHub run id is not known yet. Try again in a moment.");
    }
    const base = stripTrailingSlash(this.config.githubApiUrl);
    const url = `${base}/repos/${encodeURIComponent(this.config.githubOwner)}/${encodeURIComponent(this.config.githubRepo)}/actions/runs/${encodeURIComponent(runId)}/cancel`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: githubHeaders(this.config.githubToken),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new BridgeError(`Could not reach GitHub to cancel the run: ${(error as Error).message}`);
    }
    if (response.status === 202 || response.status === 204 || response.ok) return;
    if (response.status === 409) {
      throw new BridgeError("This GitHub Actions run has already finished.");
    }
    if (response.status === 404) {
      throw new BridgeError("GitHub could not find that Actions run to cancel it.");
    }
    const detail = await readGithubError(response);
    throw new BridgeError(`GitHub could not cancel the run: ${detail}`);
  }

  shutdown(): void {
    // no background resources
  }
}
