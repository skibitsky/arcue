import type { AgentStatus } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { isAgentPage, planName } from "./agents";

function codex(plan: string | null): AgentStatus {
  return {
    provider: "codex",
    name: "Codex",
    state: "ready",
    version: null,
    account: plan === null ? null : { label: "artist@example.com", plan },
    usage: null,
    models: [],
    problem: null,
    progress: null,
    installable: false,
    bundled: false,
    ownSignIn: false,
    windowsSandbox: null,
  };
}

describe("planName", () => {
  it("names the plans people know, and leaves out the ones Arcue doesn't", () => {
    expect(planName(codex("plus"))).toBe("ChatGPT Plus");
    expect(planName(codex("prolite"))).toBe("ChatGPT Pro Lite");
    expect(planName(codex("self_serve_business_usage_based"))).toBe("ChatGPT Business");
    expect(planName(codex("enterprise_cbp_automation"))).toBe("ChatGPT Enterprise");
    expect(planName(codex("hc_consumption"))).toBeNull();
    expect(planName(codex("unknown"))).toBeNull();
    expect(planName(codex(null))).toBeNull();
  });
});

describe("isAgentPage", () => {
  it("passes https pages of the agent's sites and refuses look-alikes", () => {
    expect(isAgentPage("codex", "https://auth.openai.com/oauth/authorize?a=b")).toBe(true);
    expect(isAgentPage("codex", "https://chatgpt.com/codex/settings/usage")).toBe(true);
    for (const url of [
      "http://auth.openai.com/",
      "https://openai.com.example.com/",
      "https://evilopenai.com/",
      "https://user@openai.com/",
      "https://openai.com:8443/",
      "file:///etc/passwd",
      "not a url",
    ]) {
      expect(isAgentPage("codex", url), url).toBe(false);
    }
  });
});
