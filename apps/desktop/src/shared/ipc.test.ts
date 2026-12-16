import { describe, expect, it } from "vitest";
import { signInUrlSchema } from "./ipc";

describe("signInUrlSchema", () => {
  it("passes only https pages of the agents' own sites", () => {
    const passes = (url: string) => signInUrlSchema.safeParse(url).success;
    expect(passes("https://auth.openai.com/oauth/authorize?client_id=x&state=y")).toBe(true);
    expect(passes("https://chatgpt.com/auth")).toBe(true);
    expect(passes("http://auth.openai.com/oauth")).toBe(false);
    expect(passes("https://openai.com.example.com/")).toBe(false);
    expect(passes("https://evilopenai.com/")).toBe(false);
    expect(passes("file:///etc/passwd")).toBe(false);
    expect(passes("javascript:alert(1)")).toBe(false);
  });
});
