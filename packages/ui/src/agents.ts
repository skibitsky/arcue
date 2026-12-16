import type {
  AgentEffort,
  AgentModel,
  AgentProviderId,
  AgentStatus,
  AgentUsageWindow,
  Settings,
} from "@arcue/protocol";
import { agentChoice } from "@arcue/protocol";

/** What the window says about each agent beyond what the core reports. */
interface AgentInfo {
  /** Who runs the agent's service. */
  company: string;
  /** The program that runs the agent on this computer, named only where people meet the program itself. */
  program: string;
  /** The plan's name for people, such as "ChatGPT Plus", or null for a plan Arcue doesn't know. */
  planName(plan: string): string | null;
  /** Where the person sees and buys more usage. */
  usageUrl: string;
  /** How much the agent's program downloads. */
  download: string;
  /** Whose account the person signs in with, such as "ChatGPT". */
  account: string;
  /** The sites whose pages the window opens for the agent, such as its sign-in and usage pages, with their subdomains. */
  sites: readonly string[];
}

const AGENTS: Record<AgentProviderId, AgentInfo> = {
  codex: {
    company: "OpenAI",
    program: "Codex",
    planName: (plan) => {
      const name = CHATGPT_PLANS[plan] ?? (plan.startsWith("enterprise") ? "Enterprise" : null);
      return name ? `ChatGPT ${name}` : null;
    },
    usageUrl: "https://chatgpt.com/codex/settings/usage",
    download: "about 150 MB",
    account: "ChatGPT",
    sites: ["openai.com", "chatgpt.com"],
  },
};

/** ChatGPT's plans by the names Codex reports, such as "prolite". */
const CHATGPT_PLANS: Readonly<Record<string, string>> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  promax: "Pro Max",
  team: "Team",
  business: "Business",
  self_serve_business_prolite: "Business",
  self_serve_business_usage_based: "Business",
  ent26: "Enterprise",
  edu: "Edu",
  edu_plus: "Edu",
  edu_pro: "Edu",
};

/** Agents Arcue shows before they can be used. */
export const COMING_AGENTS: readonly { name: string; company: string }[] = [{ name: "Claude", company: "Anthropic" }];

export function agentInfo(provider: AgentProviderId): AgentInfo {
  return AGENTS[provider];
}

/** Whether the address is an https page of the agent's own sites, the only pages the window opens for it. */
export function isAgentPage(provider: AgentProviderId, address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return false;
  return AGENTS[provider].sites.some((site) => url.hostname === site || url.hostname.endsWith(`.${site}`));
}

/** The plan's name, such as "ChatGPT Plus", or null when the agent did not say. */
export function planName(status: AgentStatus): string | null {
  const plan = status.account?.plan;
  return plan ? agentInfo(status.provider).planName(plan) : null;
}

/** Whether the person set the agent up to chat in Arcue. */
export function isConnected(settings: Settings | null, provider: AgentProviderId): boolean {
  return settings?.agents?.[provider]?.connected === true;
}

/** The model and effort the agent uses: the person's choices while the agent offers them, else the defaults. */
export function currentChoice(
  status: AgentStatus,
  settings: Settings | null,
): { model: AgentModel | null; effort: AgentEffort | null } {
  return agentChoice(status, settings?.agents?.[status.provider]);
}

/** A usage window's name: "5-hour", "Weekly". */
export function windowName(window: AgentUsageWindow): string {
  const minutes = window.minutes;
  if (minutes === null) return "Usage";
  if (Math.abs(minutes - 7 * 24 * 60) <= 60) return "Weekly";
  if (Math.abs(minutes - 24 * 60) <= 30) return "Daily";
  if (minutes >= 48 * 60) return `${Math.round(minutes / (24 * 60))}-day`;
  return `${Math.round(minutes / 60)}-hour`;
}

/** When a window resets, as short as it reads: a time today, a weekday within the week, else a date. */
export function resetTime(epochMs: number, now: number): string {
  const date = new Date(epochMs);
  if (new Date(now).toDateString() === date.toDateString()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  if (epochMs - now < 6 * 24 * 3_600_000) return date.toLocaleDateString([], { weekday: "short" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** How long until a time, such as "2 h 10 min". */
export function timeUntil(epochMs: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((epochMs - now) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  return `${Math.round(hours / 24)} days`;
}

export function percent(window: AgentUsageWindow): number {
  return Math.min(100, Math.max(0, Math.round(window.usedPercent)));
}
