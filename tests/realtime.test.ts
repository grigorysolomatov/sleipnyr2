// Realtime voice: prompt, tools, usage tally and price.
import { expect, test } from "bun:test";
import { cleanUsage, contextBlock, cost, instructions, recentLines, tools } from "../plugins/realtime/server.ts";
// @ts-ignore plain browser JavaScript, its pure helpers run here too
import { addUsage, forVoice, handoff } from "../plugins/realtime/web/realtime.js";

test("the voice model delegates and never claims an outcome itself", () => {
  const i = instructions("Ada", "Sam");
  expect(i).toContain("call ask_agent");
  expect(i).toContain("Never say something is done");
  expect(tools("Ada").map(t => t.name)).toEqual(["ask_agent", "cancel_agent"]);
});

test("it speaks as the agent, first person, in the configured style", () => {
  const i = instructions("Ada", "Sam", "", "Terse.", "CTX");
  expect(i).toContain("You are Ada");
  expect(i).toContain("first person");
  expect(i).toContain("Style: Terse.");
  expect(i.endsWith("CTX")).toBe(true);
});

test("shared context: recent messages, preferences, cards, bounded", () => {
  const m = (role: string, text: string, extra = {}) => ({ id: "m", type: "message", created: 0, updated: 0, data: { role, text, ...extra } });
  const lines = recentLines([m("user", "one"), m("agent", "two\nlines"), m("agent", "x", { skipped: true }), m("user", "", { transcript: "spoken" })] as never, "Ada", "Sam", 2);
  expect(lines).toEqual(["Ada: two lines", "Sam: spoken"]);
  const c = contextBlock({ agent: "Ada", user: "Sam", preferences: "likes tea", title: "T", recent: lines, cards: ["card A (b)"] });
  expect(c).toContain("likes tea");
  expect(c).toContain("Sam: spoken");
  expect(c).toContain("- card A (b)");
  expect(contextBlock({ agent: "Ada", user: "Sam" })).toBe("");
  expect(contextBlock({ agent: "Ada", user: "Sam", preferences: "x".repeat(20000) }).length).toBeLessThanOrEqual(6000);
});

test("the agent gets the user's own words; the model's wording only as fallback", () => {
  const a = handoff("What's the uptime?", "Sam asks: what is the uptime of the laptop");
  expect(a.text).toBe("What's the uptime?");
  expect(a.exact).toBe(true);
  expect(a.context).toContain("Sam asks");
  const b = handoff("", "check uptime");
  expect(b).toMatchObject({ text: "check uptime", exact: false });
  expect(handoff("check uptime", "Check uptime.").context).not.toContain("reading of the request");
});

test("usage blocks add up and are priced", () => {
  const sum = { audioIn: 0, audioOut: 0, textIn: 0, textOut: 0, cachedIn: 0 };
  addUsage(sum, { input_token_details: { audio_tokens: 1000, text_tokens: 2000, cached_tokens: 500 }, output_token_details: { audio_tokens: 3000, text_tokens: 100 } });
  addUsage(sum, { input_token_details: { audio_tokens: 1000 } });
  expect(sum).toEqual({ audioIn: 2000, audioOut: 3000, textIn: 2000, textOut: 100, cachedIn: 500 });
  const u = cleanUsage({ ...sum, junk: 5, textOut: -3 });
  expect(u.textOut).toBe(0);
  const usd = cost(u, { audioIn: 10, audioOut: 20, textIn: 0.6, textOut: 2.4, cachedIn: 0.3 });
  expect(usd).toBeCloseTo((2000 * 10 + 3000 * 20 + 1500 * 0.6 + 500 * 0.3) / 1e6, 9);
});

test("the agent's reply reaches the voice without action lines", () => {
  expect(forVoice("Uptime is 3 days.\n@open t_1\nMEDIA:/a.mp3", "done")).toBe("Uptime is 3 days.");
  expect(forVoice("", "stopped")).toBe("was stopped before it answered");
  expect(forVoice("boom", "error")).toContain("failed");
});
