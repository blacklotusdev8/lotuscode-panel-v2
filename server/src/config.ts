import crypto from "node:crypto";
import path from "node:path";
import dotenv from "dotenv";
import {
  AGENTS,
  DEFAULT_AGENT,
  DEFAULT_MODEL_IDS,
  DEFAULT_REPOS,
  DEFAULT_WORKFLOW_FILE,
  GITHUB_DEFAULT_OWNER,
  MODEL_CATALOG,
  PANEL_VERSION,
} from "../../shared/constants";
import type { AgentName, BridgeMode, ModelInfo, PanelLimits, RunSettings } from "../../shared/types";
import { isRecord, sanitizeHttpUrl, stripTrailingSlash } from "./util";

dotenv.config({ quiet: true } as Parameters<typeof dotenv.config>[0]);

export interface AppConfig {
  version: string;
  isProduction: boolean;
  port: number;
  host: string;
  dataDir: string;
  webDist: string;
  panelPassword: string;
  panelSecret: string;
  sessionSecret: string;
  cookieSecure: boolean | "auto";
  sessionTtlMs: number;
  trustProxy: boolean;
  publicUrl: string;
  bridgeMode: BridgeMode;
  githubOwner: string;
  githubRepo: string;
  githubToken: string;
  githubApiUrl: string;
  githubWebUrl: string;
  workflowFile: string;
  repos: string[];
  defaultRepo: string;
  defaultRef: string;
  models: ModelInfo[];
  defaultModel: string;
  autoModels: string[];
  agents: Array<{ id: AgentName; label: string; description: string }>;
  limits: PanelLimits;
  maxRunEvents: number;
  maxRunEventBytes: number;
  maxReportBytes: number;
  maxLogBytes: number;
  warnings: string[];
}

function intFromEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function csv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const isProduction = env.NODE_ENV === "production";
  const warnings: string[] = [];

  const rawMode = (env.BRIDGE_MODE || "").trim().toLowerCase();
  if (rawMode && rawMode !== "github" && rawMode !== "mock") {
    throw new Error('BRIDGE_MODE must be either "github" or "mock".');
  }
  const bridgeMode: BridgeMode = (rawMode || (isProduction ? "github" : "mock")) as BridgeMode;

  const panelPassword = env.PANEL_PASSWORD || (isProduction ? "" : "opencode");
  if (!panelPassword) throw new Error("PANEL_PASSWORD is required in production.");
  if (!env.PANEL_PASSWORD && !isProduction) warnings.push('PANEL_PASSWORD is not set; using the development password "opencode".');

  const panelSecret = env.PANEL_SECRET || (isProduction ? "" : "dev-panel-secret");
  if (!panelSecret) throw new Error("PANEL_SECRET is required in production.");
  if (!env.PANEL_SECRET && !isProduction) warnings.push('PANEL_SECRET is not set; using the development secret "dev-panel-secret".');

  let sessionSecret = env.SESSION_SECRET || "";
  if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(32).toString("hex");
    warnings.push("SESSION_SECRET is not set; panel logins will be invalidated on every restart.");
  }

  const repos = csv(env.ALLOWED_REPOS);
  const finalRepos = (repos.length ? repos : DEFAULT_REPOS).filter((repo) => /^[A-Za-z0-9._-]+$/u.test(repo));
  if (!finalRepos.length) throw new Error("ALLOWED_REPOS must contain at least one valid repository name.");
  const requestedDefaultRepo = env.DEFAULT_REPO?.trim() || finalRepos[0];
  const defaultRepo = finalRepos.includes(requestedDefaultRepo) ? requestedDefaultRepo : finalRepos[0];
  if (requestedDefaultRepo !== defaultRepo) warnings.push(`DEFAULT_REPO "${requestedDefaultRepo}" is not in ALLOWED_REPOS; using "${defaultRepo}".`);

  const defaultRef = env.DEFAULT_REF?.trim() || "main";
  const autoCandidates = csv(env.AUTO_MODELS);
  const knownIds = new Set(MODEL_CATALOG.map((model) => model.id));
  const filteredAuto = autoCandidates.filter((id) => knownIds.has(id));
  if (autoCandidates.length && filteredAuto.length !== autoCandidates.length) {
    warnings.push("Some AUTO_MODELS entries are not in the bundled model catalog and were ignored.");
  }
  const autoModels = filteredAuto.length ? filteredAuto : [...DEFAULT_MODEL_IDS];
  const defaultModel = MODEL_CATALOG[0].id;

  const publicUrl = stripTrailingSlash(sanitizeHttpUrl(env.PUBLIC_URL) || "");
  if (bridgeMode === "github" && !publicUrl) {
    warnings.push("PUBLIC_URL is not set; the workflow will rely on the PANEL_URL repository variable for callbacks.");
  }

  const githubOwner = (env.GITHUB_OWNER || GITHUB_DEFAULT_OWNER).trim();
  const githubRepo = (env.GITHUB_REPO || "").trim();
  const githubToken = (env.GITHUB_DISPATCH_TOKEN || "").trim();
  if (bridgeMode === "github") {
    const missing: string[] = [];
    if (!githubRepo) missing.push("GITHUB_REPO");
    if (!githubToken) missing.push("GITHUB_DISPATCH_TOKEN");
    if (missing.length) {
      throw new Error(
        `BRIDGE_MODE=github requires ${missing.join(" and ")}. Copy .env.example to .env and fill them in, or set BRIDGE_MODE=mock for a local demo.`,
      );
    }
  }

  const cookieSecureEnv = (env.COOKIE_SECURE || "").trim().toLowerCase();
  const cookieSecure: boolean | "auto" = cookieSecureEnv === "true" ? true : cookieSecureEnv === "false" ? false : "auto";

  const cwd = process.cwd();
  return {
    version: PANEL_VERSION,
    isProduction,
    port: intFromEnv(env.PORT, 8787, 1, 65535),
    host: env.HOST?.trim() || "0.0.0.0",
    dataDir: path.resolve(cwd, env.DATA_DIR?.trim() || "data"),
    webDist: path.resolve(cwd, env.WEB_DIST?.trim() || "web/dist"),
    panelPassword,
    panelSecret,
    sessionSecret,
    cookieSecure,
    sessionTtlMs: intFromEnv(env.SESSION_TTL_DAYS, 30, 1, 365) * 24 * 60 * 60 * 1000,
    trustProxy: env.TRUST_PROXY === "1" || env.TRUST_PROXY === "true",
    publicUrl,
    bridgeMode,
    githubOwner,
    githubRepo,
    githubToken,
    githubApiUrl: stripTrailingSlash(env.GITHUB_API_URL?.trim() || "https://api.github.com"),
    githubWebUrl: stripTrailingSlash(env.GITHUB_WEB_URL?.trim() || "https://github.com"),
    workflowFile: env.GITHUB_WORKFLOW_FILE?.trim() || DEFAULT_WORKFLOW_FILE,
    repos: finalRepos,
    defaultRepo,
    defaultRef,
    models: MODEL_CATALOG,
    defaultModel,
    autoModels,
    agents: AGENTS,
    limits: {
      messageBytes: intFromEnv(env.MAX_MESSAGE_BYTES, 16000, 1000, 48000),
      messageChars: intFromEnv(env.MAX_MESSAGE_CHARS, 12000, 500, 48000),
      contextBytes: intFromEnv(env.CONTEXT_BYTES, 24000, 2000, 32000),
    },
    maxRunEvents: intFromEnv(env.MAX_RUN_EVENTS, 25000, 1000, 200000),
    maxRunEventBytes: intFromEnv(env.MAX_RUN_EVENT_BYTES, 6_000_000, 100_000, 50_000_000),
    maxReportBytes: intFromEnv(env.MAX_REPORT_BYTES, 600_000, 10_000, 5_000_000),
    maxLogBytes: intFromEnv(env.MAX_LOG_BYTES, 400_000, 10_000, 5_000_000),
    warnings,
  };
}

export function defaultSettings(config: AppConfig): RunSettings {
  return {
    repo: config.defaultRepo,
    ref: config.defaultRef,
    agent: DEFAULT_AGENT,
    model: config.defaultModel,
    modelMode: "auto",
    android: false,
  };
}

export function normalizeSettings(raw: unknown, config: AppConfig): RunSettings {
  const base = defaultSettings(config);
  if (!isRecord(raw)) return base;
  const repo = typeof raw.repo === "string" && config.repos.includes(raw.repo) ? raw.repo : base.repo;
  const refRaw = typeof raw.ref === "string" ? raw.ref.trim() : "";
  const ref = refRaw && /^[A-Za-z0-9._\/-]{1,120}$/u.test(refRaw) && !refRaw.includes("..") ? refRaw : base.ref;
  const agent: AgentName = raw.agent === "plan" ? "plan" : "build";
  const model = typeof raw.model === "string" && config.models.some((m) => m.id === raw.model) ? raw.model : base.model;
  const modelMode = raw.modelMode === "exact" ? "exact" : "auto";
  const android = raw.android === true;
  return { repo, ref, agent, model, modelMode, android };
}

export function resolveModels(settings: RunSettings, config: AppConfig): string {
  return settings.modelMode === "exact" ? settings.model : config.autoModels.join(",");
}

export function publicConfig(config: AppConfig): import("../../shared/types").PanelConfig {
  return {
    version: config.version,
    bridgeMode: config.bridgeMode,
    githubOwner: config.bridgeMode === "github" ? config.githubOwner : undefined,
    githubRepo: config.bridgeMode === "github" ? config.githubRepo : undefined,
    hostRepoLabel: config.bridgeMode === "github" ? `${config.githubOwner}/${config.githubRepo}` : undefined,
    workflowFile: config.bridgeMode === "github" ? config.workflowFile : undefined,
    repos: config.repos,
    defaultRepo: config.defaultRepo,
    defaultRef: config.defaultRef,
    models: config.models,
    defaultModel: config.defaultModel,
    autoModels: config.autoModels,
    agents: config.agents,
    limits: config.limits,
  };
}
