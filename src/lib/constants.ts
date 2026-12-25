import type { ModelInfo } from "./types";

export const PANEL_VERSION = "1.0.0";

export const MODEL_CATALOG: ModelInfo[] = [
  { id: "opencode/deepseek-v4.1-flash-free", label: "DeepSeek V4.1 Flash", provider: "opencode", free: true },
  { id: "opencode/nemotron-3.5-super-vl-free", label: "Nemotron 3.5 Super VL", provider: "opencode", free: true },
  { id: "opencode/hy4-flash-free", label: "HY4 Flash", provider: "opencode", free: true },
  { id: "opencode/mimo-v2.6-flash-free", label: "MiMo V2.6 Flash", provider: "opencode", free: true },
  { id: "opencode/muse-ember-1.1-free", label: "Muse Ember 1.1", provider: "opencode", free: true },
  { id: "opencode/flint-v1.1-free", label: "Flint v1.1", provider: "opencode", free: true },
  { id: "opencode/nemotron-3.5-lightning-free", label: "Nemotron 3.5 Lightning", provider: "opencode", free: true },
  { id: "opencode/iceman-free", label: "Iceman", provider: "opencode", free: true },
  { id: "opencode/big-pickle", label: "Big Pickle", provider: "opencode", free: true },
  { id: "opencode/subq-savant-1.4-free", label: "SubQ Savant 1.4", provider: "opencode", free: true },
];

export const DEFAULT_MODEL_IDS = MODEL_CATALOG.map((model) => model.id);

export const DEFAULT_REPOS = ["siacode-apps", "opencode-sandbox", "blacklotus_conquer", "talaby"];

export const DEFAULT_AGENT = "build" as const;

export const AGENTS = [
  { id: "build" as const, label: "Build", description: "Reads, edits and runs code in the target repository." },
  { id: "plan" as const, label: "Plan", description: "Read-only analysis and implementation planning." },
];

export const GITHUB_DEFAULT_OWNER = "blacklotusdev8";
export const DEFAULT_WORKFLOW_FILE = "opencode-agent.yml";
