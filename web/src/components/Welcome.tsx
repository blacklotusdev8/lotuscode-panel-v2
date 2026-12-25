import type { ReactNode } from "react";
import { Bug, Compass, ShieldCheck, Sparkles } from "lucide-react";
import type { AgentName, PanelConfig } from "@shared/types";
import { isMacPlatform } from "../lib/utils";
import { LogoMark, LogoWordmark } from "./Logo";

interface WelcomeProps {
  config: PanelConfig;
  composer: ReactNode;
  onPickSuggestion: (prompt: string, agent?: AgentName) => void;
}

interface Suggestion {
  icon: typeof Compass;
  title: string;
  desc: string;
  prompt: string;
  agent: AgentName;
  tone: string;
}

const SUGGESTIONS: Suggestion[] = [
  {
    icon: Compass,
    title: "Explore the codebase",
    desc: "Map the structure and see how the pieces fit together.",
    prompt:
      "Explore this repository. Map the project structure, explain how the main pieces fit together, and point out where I should start for a new feature.",
    agent: "plan",
    tone: "orange",
  },
  {
    icon: Bug,
    title: "Find and fix a bug",
    desc: "Hunt down a problem and ship a focused patch.",
    prompt:
      "Look through the codebase for the most likely bug or rough edge in the main flow, fix it with a small focused change, and explain what was wrong.",
    agent: "build",
    tone: "red",
  },
  {
    icon: Sparkles,
    title: "Build a feature",
    desc: "Add something useful and wire it through the app.",
    prompt:
      "Add a small, useful feature that fits this project. Wire it through the UI and server, keep it consistent with the existing code, and explain how to try it.",
    agent: "build",
    tone: "purple",
  },
  {
    icon: ShieldCheck,
    title: "Review the architecture",
    desc: "Get a read-only plan of the highest-impact improvements.",
    prompt:
      "Review this repository's architecture and give me a prioritized plan of the three highest-impact improvements, with the tradeoffs of each.",
    agent: "plan",
    tone: "green",
  },
];

export function Welcome({ config, composer, onPickSuggestion }: WelcomeProps) {
  const isMac = isMacPlatform();
  return (
    <div className="welcome-scroll">
      <div className="welcome">
        <div className="welcome-glow" aria-hidden="true" />
        <div className="welcome-hero">
          <div className="welcome-brand">
            <LogoMark size={46} />
            <LogoWordmark />
          </div>
          <h1>What are we building?</h1>
          <p>
            Describe a task in your own words. OpenCode runs it on GitHub Actions and streams its thinking, tool calls,
            edits and messages live in this panel.
          </p>
        </div>

        <div className="welcome-composer">{composer}</div>

        <div className="suggestions" aria-label="Prompt ideas">
          {SUGGESTIONS.map((item) => {
            const Icon = item.icon;
            return (
              <button
                type="button"
                key={item.title}
                className="suggestion"
                onClick={() => onPickSuggestion(item.prompt, item.agent)}
                title={`Use "${item.agent === "plan" ? "Plan" : "Build"}" agent`}
              >
                <span className={`suggestion-icon tone-${item.tone}`}>
                  <Icon size={16} />
                </span>
                <span className="suggestion-text">
                  <strong>{item.title}</strong>
                  <span>{item.desc}</span>
                </span>
                <span className="suggestion-agent">{item.agent}</span>
              </button>
            );
          })}
        </div>

        <div className="welcome-tips">
          <span>
            <kbd>Enter</kbd> send
          </span>
          <span>
            <kbd>Shift</kbd>+<kbd>Enter</kbd> new line
          </span>
          <span>
            <kbd>{isMac ? "⌘K" : "Ctrl K"}</kbd> commands
          </span>
          <span className="welcome-tips-note">
            {config.bridgeMode === "mock" ? "Demo runs are simulated on this server." : "Pick Plan for read-only analysis, Build to edit code."}
          </span>
        </div>
      </div>
    </div>
  );
}
