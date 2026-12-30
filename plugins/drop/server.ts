// Secure drop: the agent asks for something secret, the user fills a box in
// the chat, the agent takes it once.
//
//   POST /drops            agent: {thread, label} -> {id, marker}; the agent
//                          puts the marker, [[drop:<id>]], in its reply
//   GET  /drops/:id        page: label and status, never the contents
//   POST /drops/:id        page: form data, text and/or file fields
//   POST /drops/:id/take   agent: the contents, once; then forgotten
//
// The item "drop" {thread, label, status, expires} holds no contents. They
// live only in this process's memory, so a restart loses what was not taken
// and the box opens again. Agent routes need the bearer key (config keyEnv,
// default SLEIPNYR2_MCP_KEY) and are refused through a proxy.
import { timingSafeEqual } from "node:crypto";
import type { Item, Kernel, ServerPlugin } from "../../kernel/contract.ts";

export interface Drop { thread: string; label: string; status: "open" | "received" | "taken"; expires: number; note?: string }
interface Held { text: string; files: { name: string; base64: string }[]; timer: ReturnType<typeof setTimeout> }
interface Notices { notify(thread: string, b: { text: string; notice: string; key?: string }): unknown }

const OPEN_MS = 24 * 3600e3; // how long a box waits to be filled
const HOLD_MS = 3600e3; // how long contents wait to be taken
export const MAX_BYTES = 20 * 1024 * 1024;

const held = new Map<string, Held>();
const fail = (status: number, error: string) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
const ok = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

function agentOnly(k: Kernel, req: Request): Response | null {
  for (const h of ["x-forwarded-for", "tailscale-user-login", "forwarded"]) if (req.headers.get(h)) return fail(403, "local only");
  const key = process.env[String(k.config.keyEnv || "SLEIPNYR2_MCP_KEY")] || "";
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") || "");
  const x = Buffer.from(m?.[1] || ""), y = Buffer.from(key);
  return key.length >= 16 && x.length === y.length && timingSafeEqual(x, y) ? null : fail(401, "unauthorised");
}

const plugin: ServerPlugin = {
  start(k) {
    // contents do not survive a restart: those boxes open again
    for (const d of k.items.list<Drop>({ type: "drop" }))
      if (d.data.status === "received") reopen(k, d.id, "The app restarted before it was picked up. Please send it again.");
  },
  stop() { for (const h of held.values()) clearTimeout(h.timer); held.clear(); },
  routes(k) {
    const find = (id: string): Item<Drop> | null => { const d = k.items.get<Drop>(id); return d?.type === "drop" ? d : null; };
    return {
      "POST /drops": async req => {
        const no = agentOnly(k, req); if (no) return no;
        const b = await req.json().catch(() => ({})) as { thread?: unknown; label?: unknown };
        const label = String(b.label ?? "").replace(/\s+/g, " ").trim().slice(0, 200), thread = String(b.thread ?? "");
        if (!label) return fail(400, "label required");
        if (k.items.get(thread)?.type !== "thread") return fail(404, "no such thread");
        const d = k.items.create<Drop>("drop", { thread, label, status: "open", expires: Date.now() + OPEN_MS });
        return ok({ id: d.id, marker: `[[drop:${d.id}]]` }, 201);
      },
      "GET /drops/:id": (_req, p) => { const d = find(p.id); return d ? ok(d) : fail(404, "no such drop"); },
      "POST /drops/:id": async (req, p) => {
        if (!find(p.id)) return fail(404, "no such drop");
        if (Number(req.headers.get("content-length") || 0) > MAX_BYTES + 65536) return fail(413, "too large (20 MB at most)");
        let form: FormData;
        try { form = await req.formData() as unknown as FormData; } catch { return fail(400, "form data required"); }
        const text = String(form.get("text") ?? "");
        const files = (form.getAll("file") as unknown[]).filter((f): f is File => typeof f !== "string");
        if (!text.trim() && !files.length) return fail(400, "nothing to send");
        if (text.length + files.reduce((n, f) => n + f.size, 0) > MAX_BYTES) return fail(413, "too large (20 MB at most)");
        const kept = await Promise.all(files.map(async f => ({ name: f.name || "file", base64: Buffer.from(await f.arrayBuffer()).toString("base64") })));
        // checked after the last await: two sends at once cannot both pass
        const d = find(p.id)!;
        if (d.data.status !== "open") return fail(409, "already sent");
        if (d.data.expires < Date.now()) return fail(410, "this box has expired; ask for a new one");
        held.set(p.id, { text, files: kept, timer: setTimeout(() => { held.delete(p.id); reopen(k, p.id, "Not picked up within an hour, so it was erased. Please send it again."); }, HOLD_MS) });
        const it = k.items.update<Drop>(p.id, { status: "received", note: null, expires: Date.now() + OPEN_MS });
        const what = [text.trim() ? "text" : "", kept.length ? `${kept.length} file${kept.length > 1 ? "s" : ""}` : ""].filter(Boolean).join(" and ");
        try {
          k.services.get<Notices>("notices").notify(d.data.thread, { key: `drop:${p.id}:${it.updated}`, notice: `Secure drop sent: ${d.data.label}`,
            text: `[Secure drop ${p.id} ("${d.data.label}") was filled in: ${what}. Take it within an hour, straight into a file (tools/drop/drop.py take ${p.id} --to <file>); never print the contents or repeat them in a reply. Then carry on with what it was for.]` });
        } catch (e) { k.log("notice failed:", (e as Error).message); }
        return ok(it);
      },
      "POST /drops/:id/take": (req, p) => {
        const no = agentOnly(k, req); if (no) return no;
        const h = held.get(p.id);
        if (!find(p.id) || !h) return fail(404, "nothing to take");
        clearTimeout(h.timer); held.delete(p.id);
        k.items.update(p.id, { status: "taken" });
        return ok({ text: h.text, files: h.files });
      },
    };
  },
};
function reopen(k: Kernel, id: string, note: string) { k.items.update(id, { status: "open", note, expires: Date.now() + OPEN_MS }); }
export default plugin;
