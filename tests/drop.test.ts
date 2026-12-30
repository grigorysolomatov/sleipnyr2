// Secure drop: contents reach the agent once and are stored nowhere.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../kernel/server.ts";

const KEY = "drop-test-key-0123456789", SECRET = "sk-very-secret-value-42";
process.env.DROP_TEST_KEY = KEY;
const dir = mkdtempSync(join(tmpdir(), "sleipnyr2-drop-"));
const app = await createApp({
  listen: { host: "127.0.0.1", port: 0 }, dataDir: dir, app: { name: "Test", shortName: "Test", home: "chat" }, user: { id: "me", name: "Me" },
  plugins: { "agent-hermes": { agents: [] }, "transcribe-http": { url: "" }, chat: { agent: "stub" }, drop: { keyEnv: "DROP_TEST_KEY" } },
} as never);
afterAll(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });

const auth = { authorization: `Bearer ${KEY}` };
const req = (method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
  app.fetch(new Request("http://x" + path, { method, body, headers }));
const thread = app.store.items("test").create("thread", { title: "T", agent: "stub", state: {} }).id;
const ask = async () => (await (await req("POST", "/p/drop/drops", JSON.stringify({ thread, label: "API key" }), auth)).json()) as { id: string; marker: string };
const form = (text: string, file?: File) => { const f = new FormData(); f.append("text", text); if (file) f.append("file", file); return f; };

test("only the local agent may ask or take", async () => {
  const body = JSON.stringify({ thread, label: "x" });
  expect((await req("POST", "/p/drop/drops", body)).status).toBe(401);
  expect((await req("POST", "/p/drop/drops", body, { ...auth, "x-forwarded-for": "1.2.3.4" })).status).toBe(403);
  const { id } = await ask();
  expect((await req("POST", `/p/drop/drops/${id}/take`, "{}")).status).toBe(401);
});

test("sent once, taken once, stored nowhere", async () => {
  const { id, marker } = await ask();
  expect(marker).toBe(`[[drop:${id}]]`);
  expect((await req("POST", `/p/drop/drops/${id}`, form("  "))).status).toBe(400);
  const sent = await req("POST", `/p/drop/drops/${id}`, form(SECRET, new File([SECRET], "k.pem")));
  expect(sent.status).toBe(200);
  expect(await sent.text()).not.toContain(SECRET);
  expect((await req("POST", `/p/drop/drops/${id}`, form("again"))).status).toBe(409);
  expect(await (await req("GET", `/p/drop/drops/${id}`)).text()).not.toContain(SECRET);
  const log = await (await req("GET", `/p/chat/threads/${thread}/messages`)).text();
  expect(log).toContain("Secure drop sent: API key");
  const got = await (await req("POST", `/p/drop/drops/${id}/take`, "{}", auth)).json() as { text: string; files: { name: string; base64: string }[] };
  expect(got.text).toBe(SECRET);
  expect(Buffer.from(got.files[0].base64, "base64").toString()).toBe(SECRET);
  expect((await req("POST", `/p/drop/drops/${id}/take`, "{}", auth)).status).toBe(404);
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true }))
    if (f.isFile()) expect(readFileSync(join(f.parentPath, f.name)).includes(SECRET)).toBe(false);
});
