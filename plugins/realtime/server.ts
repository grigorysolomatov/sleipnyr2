// Realtime voice: the server half. The browser talks to the OpenAI Realtime
// API directly over WebRTC; this plugin only mints a short-lived client
// secret for it (the API key never leaves the server) and keeps one line per
// session for cost (length, token counts), nothing of what was said.
//   POST /p/realtime/session  {thread?} -> {secret, expiresAt, model, maxSeconds, id}
//                             thread = the conversation the bar talks to: its last
//                             messages go into the instructions as shared context
//   POST /p/realtime/usage    {id, seconds, usage} -> {ok}: the page's tally
//                             at the end of a session, logged with a price
// Config (plugins.realtime): model (default gpt-realtime-2.1-mini), voice,
// maxSeconds (session cap, default 900), prices (USD per 1M tokens),
// style (how it talks; default STYLE), instructions (extra lines for the voice
// model), transcribe (input transcription model, default gpt-4o-mini-transcribe;
// its text is what goes to the agent), preferences (text) or preferencesFile
// (a file read at every session start, so it can change without a restart):
// a short summary of the user's preferences, never a full agent memory, since
// it is sent to OpenAI; recentMessages (default 8), runningCards (default true:
// titles of running Kanban cards via kanbanUrl, default the allowlist
// kanban-proxy http://127.0.0.1:9120, key env keyEnv, default KANBAN_PROXY_KEY;
// skipped when no key). Key: env OPENAI_API_KEY.
// Feature switch "realtime" (Settings > Features, default on).
import { readFileSync } from "node:fs";
import type { Item, Kernel, ServerPlugin } from "../../kernel/contract.ts";

const MINT = "https://api.openai.com/v1/realtime/client_secrets";
const MODEL = "gpt-realtime-2.1-mini";
const TRANSCRIBE = "gpt-4o-mini-transcribe";
export const STYLE = "Answer first, then stop. Short, blunt, plain words, no filler, no pleasantries, "
  + "no lists or markup. US spelling.";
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

/** What the voice model is told: it IS the agent, speaking; real work goes
 *  through ask_agent to the same agent at work on the computer. */
export function instructions(agent: string, user: string, extra = "", style = STYLE, context = ""): string {
  return [
    `You are ${agent}, ${user}'s assistant. You are talking with ${user} by voice. If asked who you are, you are ${agent}.`,
    `Always speak as yourself in the first person: "I'll check", "I'm on it", "I found". Never mention another agent, a back end, a hand-off or that you pass anything on.`,
    `Style: ${style}`,
    `Keep every spoken reply to one or two sentences.`,
    `Handle greetings, small talk, clarifying questions and anything the context below already answers yourself, without a tool.`,
    `Anything about ${user}'s computer, files, projects, mail, calendar, tasks, current facts you do not know for certain, or any action: call ask_agent (that is you doing the work on the computer). Then say in a few words that you are on it, and keep talking with ${user} if he wants.`,
    `When a system message with the result of your work arrives (it starts with "Your work"), tell ${user} the gist in one to three short sentences, as your own answer. Never add facts it does not contain.`,
    `Never say something is done, fixed, sent or found unless that result says so. While waiting, say you are still working on it.`,
    `If ${user} wants to stop or cancel the running work, call cancel_agent.`,
    `Speak English unless ${user} speaks another language.`,
    extra,
    context,
  ].filter(Boolean).join("\n");
}

export function tools(agent: string) {
  return [
    { type: "function", name: "ask_agent",
      description: `Do real work on the computer as ${agent}: files, projects, mail, tasks, facts you are unsure of, any action. The user's own words of this turn are sent with it. Returns at once with "submitted"; the result arrives later as a system message.`,
      parameters: { type: "object", properties: { request: { type: "string", description: "The request, self-contained, in the user's words, with any detail from earlier in this conversation it depends on" } }, required: ["request"] } },
    { type: "function", name: "cancel_agent",
      description: `Stop the work running for this conversation now.`,
      parameters: { type: "object", properties: {} } },
  ];
}

interface Msg { role?: string; text?: string; transcript?: string; notice?: string; skipped?: boolean; status?: string }
const clip = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + "\u2026" : t);
const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();

/** The last messages of a thread as short lines, oldest first (shared context). */
export function recentLines(msgs: Item<Msg>[], agent: string, user: string, n = 8, each = 360): string[] {
  return msgs.filter(m => !m.data.skipped && m.data.status !== "cancelled")
    .map(m => {
      const d = m.data, text = oneLine(String(d.notice || d.text || d.transcript || ""));
      return text ? `${d.role === "agent" ? agent : user}: ${clip(text, each)}` : "";
    }).filter(Boolean).slice(-n);
}

/** The context block appended to the instructions, bounded to about 1500 tokens. */
export function contextBlock(p: { agent: string; user: string; preferences?: string; title?: string; recent?: string[]; cards?: string[] }): string {
  const out: string[] = [];
  const prefs = (p.preferences || "").trim();
  if (prefs) out.push(`What you know about ${p.user} (preferences):\n${clip(prefs, 2400)}`);
  if (p.recent?.length) out.push(`The conversation this voice session belongs to${p.title ? ` ("${clip(oneLine(p.title), 80)}")` : ""}, latest messages, oldest first. You may refer to them directly:\n${p.recent.join("\n")}`);
  if (p.cards?.length) out.push(`Work running now (Kanban cards):\n${p.cards.slice(0, 12).map(c => `- ${clip(oneLine(c), 100)}`).join("\n")}`);
  return out.length ? clip(`Shared context at session start:\n${out.join("\n\n")}`, 6000) : "";
}

const plugin: ServerPlugin = {
  routes(k: Kernel) {
    const model = String(k.config.model || MODEL), voice = String(k.config.voice || "marin");
    const maxSeconds = Math.max(60, Math.min(3600, Number(k.config.maxSeconds || 900)));
    const prices = { ...PRICES, ...((k.config.prices || {}) as Record<string, Price>) };
    const agent = k.app?.agentName || "the agent", user = k.user?.name || "the user";
    const on = () => { try { return k.settings().features[FEATURE] !== false; } catch { return true; } };
    const open = new Map<string, { model: string; t0: number }>();
    const style = String(k.config.style || STYLE), transcribe = String(k.config.transcribe || TRANSCRIBE);
    const nRecent = Math.max(0, Math.min(20, Number(k.config.recentMessages ?? 8)));
    const preferences = () => {
      const f = String(k.config.preferencesFile || "");
      if (f) { try { return readFileSync(f, "utf8"); } catch (e) { k.log(`realtime: preferences file unreadable (${(e as Error).message.slice(0, 80)})`); } }
      return String(k.config.preferences || "");
    };
    const threadOf = (id: string) => {
      if (id.startsWith("view:")) {
        const view = id.slice(5);
        return k.items.list<{ view?: string; title?: string }>({ type: "thread", order: "created", limit: 10000 }).find(t => t.data.view === view) || null;
      }
      const t = k.items.get<{ title?: string }>(id); return t?.type === "thread" ? t : null;
    };
    let cardCache = { at: 0, cards: [] as string[] };
    async function runningCards(): Promise<string[]> {
      if (k.config.runningCards === false) return [];
      const key = process.env[String(k.config.keyEnv || "KANBAN_PROXY_KEY")] || "";
      if (!key) return [];
      if (Date.now() - cardCache.at < 60_000) return cardCache.cards;
      const url = String(k.config.kanbanUrl || "http://127.0.0.1:9120").replace(/\/+$/, "") + "/api/plugins/kanban";
      const get = async (p: string) => {
        const r = await fetch(url + p, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(1500) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      };
      try {
        const b = await get("/boards") as { boards?: { slug: string; archived?: boolean; counts?: Record<string, number> }[] };
        const busy = (b.boards || []).filter(x => !x.archived && (x.counts?.running || 0) > 0).slice(0, 6);
        const lists = await Promise.all(busy.map(x => get(`/board?board=${encodeURIComponent(x.slug)}`).catch(() => null)));
        const cards: string[] = [];
        lists.forEach((d, i) => {
          const col = (d as { columns?: { name: string; tasks?: { title?: string }[] }[] } | null)?.columns?.find(c => c.name === "running");
          for (const t of col?.tasks || []) if (t.title) cards.push(`${t.title} (${busy[i].slug})`);
        });
        cardCache = { at: Date.now(), cards };
      } catch (e) { k.log(`realtime: running cards skipped (${(e as Error).message.slice(0, 80)})`); cardCache = { at: Date.now(), cards: [] }; }
      return cardCache.cards;
    }
    async function context(threadId: string): Promise<string> {
      const t = threadId ? threadOf(threadId) : null;
      const recent = t && nRecent ? recentLines(k.items.list<Msg>({ type: "message", linkedTo: { rel: "in", to: t.id }, order: "-created", limit: nRecent * 3 }).reverse(), agent, user, nRecent) : [];
      const title = t && !(t.data as { view?: string }).view ? String((t.data as { title?: string }).title || "") : "";
      return contextBlock({ agent, user, preferences: preferences(), title, recent, cards: await runningCards() });
    }
    return {
      "POST /session": async req => {
        if (!on()) return fail("realtime voice is switched off", 403);
        const key = process.env.OPENAI_API_KEY;
        if (!key) return fail("no OpenAI API key on the server", 503);
        const b = await req.json().catch(() => ({})) as { thread?: unknown };
        const thread = typeof b.thread === "string" && /^(view:[a-z][a-z0-9-]{0,30}|[a-z]_[a-z0-9]{4,40})$/.test(b.thread) ? b.thread : "";
        const ctx = await context(thread).catch(e => { k.log(`realtime: context skipped (${(e as Error).message.slice(0, 80)})`); return ""; });
        const session = {
          type: "realtime", model, output_modalities: ["audio"],
          instructions: instructions(agent, user, String(k.config.instructions || ""), style, ctx),
          tools: tools(agent), tool_choice: "auto",
          audio: { input: { turn_detection: null, noise_reduction: { type: "near_field" }, transcription: { model: transcribe } }, output: { voice } },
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
        k.log(`realtime: session ${id} started (${model}, context ${ctx.length} chars${thread ? "" : ", no thread"})`);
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
