// Realtime voice: the server half. The browser talks to the OpenAI Realtime
// API directly over WebRTC; this plugin only mints a short-lived client
// secret for it (the API key never leaves the server) and keeps one line per
// session for cost (length, token counts), nothing of what was said.
//   POST /p/realtime/session  -> {secret, expiresAt, model, maxSeconds, id}
//   POST /p/realtime/usage    {id, seconds, usage} -> {ok}: the page's tally
//                             at the end of a session, logged with a price
// Config (plugins.realtime): model (default gpt-realtime-2.1-mini), voice,
// maxSeconds (session cap, default 900), prices (USD per 1M tokens),
// instructions (extra lines for the voice model). Key: env OPENAI_API_KEY.
// Feature switch "realtime" (Settings > Features, default on).
import type { Kernel, ServerPlugin } from "../../kernel/contract.ts";

const MINT = "https://api.openai.com/v1/realtime/client_secrets";
const MODEL = "gpt-realtime-2.1-mini";
export const FEATURE = "realtime";

/** USD per 1M tokens (2026-12, platform pricing page). */
const PRICES: Record<string, Price> = {
  "gpt-realtime-2.1-mini": { audioIn: 10, audioOut: 20, textIn: 0.6, textOut: 2.4, cachedIn: 0.3 },
  "gpt-realtime-2.1": { audioIn: 32, audioOut: 64, textIn: 4, textOut: 24, cachedIn: 0.4 },
};
interface Price { audioIn: number; audioOut: number; textIn: number; textOut: number; cachedIn: number }
export interface Usage { audioIn: number; audioOut: number; textIn: number; textOut: number; cachedIn: number }

const fail = (error: string, status: number) => Response.json({ error }, { status });
const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);

/** Sums the token counts of response.done usage blocks (the page sends the sum). */
export function cleanUsage(u: unknown): Usage {
  const o = (u && typeof u === "object" ? u : {}) as Record<string, unknown>;
  return { audioIn: num(o.audioIn), audioOut: num(o.audioOut), textIn: num(o.textIn), textOut: num(o.textOut), cachedIn: num(o.cachedIn) };
}
/** USD for those tokens; cached input is counted at the cached price only. */
export function cost(u: Usage, p: Price): number {
  return (u.audioIn * p.audioIn + u.audioOut * p.audioOut + Math.max(0, u.textIn - u.cachedIn) * p.textIn
    + u.cachedIn * p.cachedIn + u.textOut * p.textOut) / 1e6;
}

/** What the voice model is told: a front end that hands real work to the agent. */
export function instructions(agent: string, user: string, extra = ""): string {
  return [
    `You are the spoken front end of ${agent}, ${user}'s assistant agent. You hear ${user} and answer by voice.`,
    `Keep every spoken reply short: one or two sentences, plain words, no lists, no markup.`,
    `Handle greetings, small talk and clarifying questions yourself.`,
    `Anything about ${user}'s computer, files, projects, mail, calendar, tasks, current facts you do not know for certain, or any action: call ask_agent with the full request in ${user}'s words plus any detail from this conversation. Then say briefly that ${agent} is on it, and keep talking with ${user} if he wants.`,
    `When a message from ${agent} arrives (it starts with "${agent} replied"), tell ${user} the gist in one to three short sentences. Never add facts it does not contain.`,
    `Never say something is done, fixed, sent or found unless ${agent}'s reply says so. While waiting, say ${agent} is still working.`,
    `If ${user} wants to stop or cancel what ${agent} is doing, call cancel_agent.`,
    `Speak English unless ${user} speaks another language.`,
    extra,
  ].filter(Boolean).join("\n");
}

export function tools(agent: string) {
  return [
    { type: "function", name: "ask_agent",
      description: `Hand a request to ${agent}, the agent that can act on the computer and knows the user's projects. Returns at once with "submitted"; ${agent}'s answer arrives later as a message.`,
      parameters: { type: "object", properties: { request: { type: "string", description: "The full request, self-contained" } }, required: ["request"] } },
    { type: "function", name: "cancel_agent",
      description: `Stop what ${agent} is working on now.`,
      parameters: { type: "object", properties: {} } },
  ];
}

const plugin: ServerPlugin = {
  routes(k: Kernel) {
    const model = String(k.config.model || MODEL), voice = String(k.config.voice || "marin");
    const maxSeconds = Math.max(60, Math.min(3600, Number(k.config.maxSeconds || 900)));
    const prices = { ...PRICES, ...((k.config.prices || {}) as Record<string, Price>) };
    const agent = k.app?.agentName || "the agent", user = k.user?.name || "the user";
    const on = () => { try { return k.settings().features[FEATURE] !== false; } catch { return true; } };
    const open = new Map<string, { model: string; t0: number }>();
    return {
      "POST /session": async () => {
        if (!on()) return fail("realtime voice is switched off", 403);
        const key = process.env.OPENAI_API_KEY;
        if (!key) return fail("no OpenAI API key on the server", 503);
        const session = {
          type: "realtime", model, output_modalities: ["audio"],
          instructions: instructions(agent, user, String(k.config.instructions || "")),
          tools: tools(agent), tool_choice: "auto",
          audio: { input: { turn_detection: null, noise_reduction: { type: "near_field" } }, output: { voice } },
        };
        let r: Response;
        try {
          r = await fetch(MINT, { method: "POST", signal: AbortSignal.timeout(15000),
            headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
            body: JSON.stringify({ expires_after: { anchor: "created_at", seconds: 120 }, session }) });
        } catch (e) { return fail(`OpenAI unreachable (${(e as Error).name})`, 502); }
        const d = await r.json().catch(() => ({})) as { value?: string; expires_at?: number; session?: { id?: string }; error?: { message?: string } };
        if (!r.ok || !d.value) return fail(`OpenAI refused the session (HTTP ${r.status}${d.error?.message ? `: ${d.error.message.slice(0, 160)}` : ""})`, 502);
        const id = d.session?.id || `rt-${Date.now()}`;
        open.set(id, { model, t0: Date.now() });
        for (const [x, s] of open) if (Date.now() - s.t0 > 2 * 3600_000) open.delete(x);
        k.log(`realtime: session ${id} started (${model})`);
        return Response.json({ secret: d.value, expiresAt: d.expires_at, model, maxSeconds, id });
      },
      "POST /usage": async req => {
        const b = await req.json().catch(() => ({})) as { id?: string; seconds?: number; usage?: unknown };
        const s = open.get(String(b.id || "")); if (!s) return fail("unknown session", 404);
        open.delete(String(b.id));
        const u = cleanUsage(b.usage), seconds = Math.round((Date.now() - s.t0) / 1000);
        const usd = prices[s.model] ? cost(u, prices[s.model]) : NaN;
        k.log(`realtime: session ${b.id} ended after ${seconds} s (${s.model}), tokens audio ${u.audioIn}/${u.audioOut} text ${u.textIn}/${u.textOut} cached ${u.cachedIn}, about $${usd.toFixed(4)}`);
        return Response.json({ ok: true, seconds, usd });
      },
    };
  },
};
export default plugin;
