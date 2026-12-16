// Realtime voice: push-to-talk with a fast spoken front end (OpenAI
// Realtime over WebRTC) that hands every real request to the agent. It is a
// modality of the shared bar: one tap on its button (between hands-free talk
// and the mic) opens a session; then
//   - hold the talk button in the bar (or Space) while speaking; release =
//     end of the turn. Pressing while it speaks cuts it off (barge-in)
//   - the voice speaks as the agent (same name, first person). It answers
//     small talk itself; for anything real it calls ask_agent, which sends
//     the user's own words of that turn (input transcription; the model's
//     wording only when there is no transcript) through the bar
//     (ctx.bar.deliver) as a message in the conversation the bar talks to,
//     marked "from realtime voice", and returns "submitted" at once
//   - at the start the server puts that conversation's last messages into
//     the voice model's instructions (the page names the thread)
//   - when the agent's reply is finished it is given to the voice model,
//     which speaks a short summary; cancel_agent stops a running turn
//   - X / Esc ends the session; it also ends by itself after maxSeconds
// The API key stays on the server (POST /p/realtime/session mints a
// short-lived secret). Nothing of the spoken exchange is stored, only the
// messages that went to the agent; the page reports token counts at the end.
// Plain JavaScript, an extension: extend(host, ctx); it only needs ctx.bar.
const API = "/p/realtime";
const CALLS = "https://api.openai.com/v1/realtime/calls";
const BOLT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3L5 13h6l-1 8 8-10h-6z"/></svg>';
const HOLD = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
const MIN_HOLD_MS = 250;  // shorter = a slip, not a turn
const TAIL_MS = 250;      // audio still in flight when the button comes up
const MAX_REPLY = 6000;   // characters of the agent's reply given to the voice model
const ENDED = ["done", "error", "stopped", "cancelled"];
const WAIT_TRANSCRIPT_MS = 4000; // how long ask_agent waits for the turn's transcript
const NOTE = "[Sent by the realtime voice front end: these are the user's own spoken words (a transcript), "
  + "which the voice handed to you to act on. Your reply is read aloud in your name by that voice: "
  + "put the answer or outcome first, keep it brief.]";
const icon = s => { const t = document.createElement("template"); t.innerHTML = s; return t.content.firstChild; };
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...kids.filter(x => x != null));
  return el;
};

/** The agent's reply as the voice model should get it: no action or media lines, bounded. */
export function forVoice(text, status) {
  const t = String(text || "").split("\n").filter(l => !/^\s*(@[a-z-]+\b|MEDIA:)/.test(l)).join("\n").trim();
  if (status === "error") return t ? `failed with this error: ${t.slice(0, 500)}` : "failed (no details)";
  if (status === "stopped" || status === "cancelled") return t ? `was stopped; what it had written so far: ${t.slice(0, MAX_REPLY)}` : "was stopped before it answered";
  return t.length > MAX_REPLY ? t.slice(0, MAX_REPLY) + " [cut]" : t || "(an empty reply)";
}

/** What goes to the agent: the user's own words when there is a transcript,
 *  else the voice model's wording; the model's wording stays as agent-only
 *  context when it differs (it may carry detail from earlier turns). */
export function handoff(transcript, request) {
  const words = String(transcript || "").trim(), model = String(request || "").trim();
  if (!words) return { text: model, exact: false, context: NOTE };
  const same = words.toLowerCase().replace(/\W+/g, " ").trim() === model.toLowerCase().replace(/\W+/g, " ").trim();
  return { text: words, exact: true, context: same || !model ? NOTE : `${NOTE}\n[The voice model's reading of the request, which may add detail from earlier in the spoken conversation: ${model}]` };
}

/** Adds one response.done usage block to a running tally. */
export function addUsage(sum, u) {
  const i = u?.input_token_details || {}, o = u?.output_token_details || {};
  sum.audioIn += i.audio_tokens || 0; sum.textIn += i.text_tokens || 0; sum.cachedIn += i.cached_tokens || 0;
  sum.audioOut += o.audio_tokens || 0; sum.textOut += o.text_tokens || 0;
  return sum;
}

export function extend(host, ctx) {
  if (!ctx.bar?.modality || !window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) return;
  const agent = ctx.app?.agentName || "the agent";
  const log = window.__rtLog = []; // timings for tests: {t, ev, ...}
  const mark = (ev, extra = {}) => { const e = { t: Math.round(performance.now()), ev, ...extra }; log.push(e); if (log.length > 600) log.shift(); return e; };

  const mod = ctx.bar.modality({ id: "realtime", tip: "Realtime voice (hold to talk)", icon: BOLT, order: 35, onclick: () => (s ? stop() : start()) });
  const holdBtn = h("button", { class: "mb-btn mb-ic rt-hold", type: "button", "data-tip": "Hold to talk (or hold Space)", "aria-label": "Hold to talk" }, icon(HOLD));
  const follow = () => { const on = ctx.feature ? ctx.feature("realtime") : true; mod.el.hidden = !on; if (!on && s) stop(); };
  queueMicrotask(follow); ctx.onSettings?.(follow);

  let s = null; // the running session
  const show = (what, tone) => { if (s) mod.word(what, tone); };
  function idle() {
    if (!s) return;
    if (s.held) show("Listening", "here");
    else if (s.speaking) show("Speaking", "agent");
    else if (s.waiting.size) show(`${agent} is working\u2026`, "agent");
    else if (s.responding) show("Thinking\u2026");
    else show("Hold to talk");
  }
  const sendEv = ev => { if (s?.dc?.readyState === "open") s.dc.send(JSON.stringify(ev)); };

  async function start() {
    if (s) return;
    const session = s = { pc: null, dc: null, mic: null, audio: null, held: false, speaking: false, responding: false,
      waiting: new Map(), inbox: [], heard: new Map(), turn: "", used: new Set(), usage: { audioIn: 0, audioOut: 0, textIn: 0, textOut: 0, cachedIn: 0 },
      id: "", cap: 0, wake: null, ac: null, meter: null, pressT: 0, releaseT: 0, ended: null };
    mod.live({ stop: () => stop(), stopTip: "End realtime voice (Esc)", extra: [holdBtn] });
    show("Connecting\u2026");
    try {
      const pin = ctx.bar.pin?.();
      const tok = await ctx.api(`${API}/session`, { method: "POST", json: pin?.thread ? { thread: pin.thread } : {} });
      if (s !== session) return;
      session.id = tok.id;
      session.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      const track = session.mic.getAudioTracks()[0]; track.enabled = false; // only while held
      const pc = session.pc = new RTCPeerConnection();
      session.audio = h("audio", { autoplay: true }); session.audio.hidden = true; document.body.append(session.audio);
      pc.ontrack = e => { session.audio.srcObject = e.streams[0]; meterOn(e.streams[0], "out"); };
      pc.addTrack(track, session.mic);
      const dc = session.dc = pc.createDataChannel("oai-events");
      dc.onmessage = e => { if (s === session) onEvent(JSON.parse(e.data)); };
      const opened = new Promise((ok, bad) => { dc.onopen = ok; setTimeout(() => bad(new Error("no answer from OpenAI")), 15000); });
      pc.onconnectionstatechange = () => { mark("pc", { state: pc.connectionState }); if (s === session && ["failed", "closed"].includes(pc.connectionState)) stop("Realtime voice lost its connection"); };
      await pc.setLocalDescription(await pc.createOffer());
      const r = await fetch(CALLS, { method: "POST", body: pc.localDescription.sdp, headers: { authorization: `Bearer ${tok.secret}`, "content-type": "application/sdp" } });
      if (!r.ok) throw new Error(`OpenAI refused the call (HTTP ${r.status})`);
      await pc.setRemoteDescription({ type: "answer", sdp: await r.text() });
      await opened;
      if (s !== session) return;
      meterOn(session.mic, "in");
      session.cap = setTimeout(() => stop(`Realtime voice ended after ${Math.round(tok.maxSeconds / 60)} min (session cap)`), tok.maxSeconds * 1000);
      try { session.wake = await navigator.wakeLock?.request("screen"); } catch { /* fine */ }
      mark("start", { model: tok.model, target: ctx.bar.focused(), thread: pin?.thread || "" });
      idle();
    } catch (e) {
      console.error(e); mark("error", { message: String(e.message || e) });
      const why = e?.name === "NotAllowedError" ? "Microphone blocked" : `Realtime voice could not start: ${e.message || e}`;
      stop(why); ctx.bar.say(why, true);
    }
  }

  function stop(why = "") {
    const session = s; if (!session) return;
    s = null; clearTimeout(session.cap);
    try { session.dc?.close(); session.pc?.close(); } catch { /* closing */ }
    session.mic?.getTracks().forEach(t => t.stop());
    session.audio?.remove(); session.wake?.release().catch(() => {});
    if (session.meter) cancelAnimationFrame(session.meter.raf); session.ac?.close().catch(() => {});
    if (session.id) fetch(`${API}/usage`, { method: "POST", keepalive: true, headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: session.id, usage: session.usage }) }).catch(() => {});
    mark("stop", { why, usage: session.usage });
    mod.end();
    if (why) { ctx.bar.say(why); setTimeout(() => { if (!s) ctx.bar.say(""); }, 3000); }
  }
  addEventListener("pagehide", () => stop());

  // ------------------------------------------------------------ level meter
  function meterOn(stream, side) {
    const session = s; if (!session) return;
    session.ac ||= new AudioContext();
    const an = session.ac.createAnalyser(); an.fftSize = 512;
    session.ac.createMediaStreamSource(stream).connect(an);
    session.meter ||= { raf: 0, an: {} };
    session.meter.an[side] = an;
    if (session.meter.raf) return;
    const buf = new Float32Array(512);
    const tick = () => {
      if (s !== session) return;
      const a = session.held ? session.meter.an.in : session.speaking ? session.meter.an.out : null;
      let v = 0;
      if (a) { a.getFloatTimeDomainData(buf); let sum = 0; for (const x of buf) sum += x * x; v = Math.min(1, Math.sqrt(sum / buf.length) * 25); }
      mod.level(v); session.meter.raf = requestAnimationFrame(tick);
    };
    session.meter.raf = requestAnimationFrame(tick);
  }

  // ------------------------------------------------------------ push to talk
  function press() {
    if (!s || s.held || s.dc?.readyState !== "open") return;
    s.held = true; s.pressT = performance.now();
    if (s.speaking || s.responding) { mark("barge-in"); sendEv({ type: "response.cancel" }); sendEv({ type: "output_audio_buffer.clear" }); }
    sendEv({ type: "input_audio_buffer.clear" });
    s.mic.getAudioTracks()[0].enabled = true;
    mark("press"); idle();
  }
  function release() {
    const session = s; if (!session?.held) return;
    session.held = false; const heldMs = performance.now() - session.pressT;
    idle();
    setTimeout(() => {
      if (s !== session) return;
      if (!session.held) session.mic.getAudioTracks()[0].enabled = false;
      if (heldMs < MIN_HOLD_MS) { sendEv({ type: "input_audio_buffer.clear" }); mark("slip", { ms: Math.round(heldMs) }); return flush(); }
      session.releaseT = performance.now();
      sendEv({ type: "input_audio_buffer.commit" }); sendEv({ type: "response.create" });
      mark("release", { heldMs: Math.round(heldMs) });
    }, TAIL_MS);
  }
  holdBtn.addEventListener("pointerdown", e => { e.preventDefault(); e.stopPropagation(); holdBtn.setPointerCapture?.(e.pointerId); press(); });
  for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) holdBtn.addEventListener(ev, () => release());
  holdBtn.addEventListener("contextmenu", e => e.preventDefault());
  const typing = e => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName) || e.target?.isContentEditable;
  addEventListener("keydown", e => { if (s && e.code === "Space" && !typing(e)) { e.preventDefault(); if (!e.repeat) press(); } });
  addEventListener("keyup", e => { if (s && e.code === "Space" && !typing(e)) { e.preventDefault(); release(); } });

  // ------------------------------------------------------------ the model's events
  function onEvent(ev) {
    switch (ev.type) {
      case "response.created": s.responding = true; mark("response.created", { id: ev.response?.id, sinceRelease: since() }); break;
      case "output_audio_buffer.started": s.speaking = true; mark("first-audio", { sinceRelease: since() }); break;
      case "output_audio_buffer.stopped": s.speaking = false; mark("speak-end"); flush(); break;
      case "output_audio_buffer.cleared": s.speaking = false; mark("output_audio_buffer.cleared"); break;
      case "response.output_audio_transcript.done": mark("said", { text: ev.transcript }); break;
      case "response.done": {
        const r = ev.response || {};
        s.responding = false; addUsage(s.usage, r.usage);
        mark("response.done", { status: r.status, usage: r.usage });
        const calls = (r.output || []).filter(o => o.type === "function_call");
        if (calls.length) runCalls(calls); else flush();
        break;
      }
      case "input_audio_buffer.committed": s.turn = ev.item_id || ""; mark("committed", { item: ev.item_id }); break;
      case "conversation.item.input_audio_transcription.completed":
        s.heard.set(ev.item_id, ev.transcript || ""); mark("heard", { item: ev.item_id, text: ev.transcript }); break;
      case "conversation.item.input_audio_transcription.failed":
        s.heard.set(ev.item_id, ""); mark("heard-failed", { item: ev.item_id, message: ev.error?.message }); break;
      case "error": mark("error", { message: ev.error?.message, code: ev.error?.code });
        if (!/no active response|cancel/i.test(ev.error?.message || "")) console.warn("realtime:", ev.error); break;
      default: if (/^(session|input_audio_buffer)\./.test(ev.type)) mark(ev.type);
    }
    idle();
  }
  const since = () => (s?.releaseT ? Math.round(performance.now() - s.releaseT) : null);

  async function runCalls(calls) {
    const session = s, item = s.turn; // the user turn these calls answer
    for (const c of calls) {
      let out;
      try { const args = JSON.parse(c.arguments || "{}"); out = c.name === "ask_agent" ? await ask(c.call_id, String(args.request || ""), item) : c.name === "cancel_agent" ? await cancel() : { error: "unknown tool" }; }
      catch (e) { out = { error: String(e.message || e) }; }
      mark("tool", { name: c.name, out });
      if (s !== session) return;
      sendEv({ type: "conversation.item.create", item: { type: "function_call_output", call_id: c.call_id, output: JSON.stringify(out) } });
    }
    sendEv({ type: "response.create" });
  }

  /** The transcript of a user turn, waiting a little for it; "" if none or already sent. */
  async function heardOf(item) {
    const session = s;
    if (!item || session.used.has(item)) return "";
    for (const t0 = performance.now(); !session.heard.has(item) && performance.now() - t0 < WAIT_TRANSCRIPT_MS && s === session;)
      await new Promise(ok => setTimeout(ok, 50));
    const text = session.heard.get(item) || "";
    if (text) session.used.add(item);
    return text;
  }
  async function ask(callId, request, item) {
    const got = handoff(await heardOf(item), request);
    if (!got.text) return { error: "empty request" };
    const sent = performance.now();
    const out = await ctx.bar.deliver({ text: got.text, files: [], from: "realtime voice", context: got.context, clientId: `rt-${callId}` });
    if (!out?.reply?.id) return { error: "this view does not answer" };
    const w = { reply: out.reply.id, thread: out.user?.data?.thread, user: out.user?.id, sent };
    s.waiting.set(out.reply.id, w);
    mark("submitted", { reply: w.reply, thread: w.thread, request, text: got.text, exact: got.exact });
    if (ENDED.includes(out.reply.data?.status)) arrived(out.reply);
    return { status: "submitted", note: "You are working on it; the result will arrive as a system message." };
  }
  async function cancel() {
    const ws = [...(s?.waiting.values() || [])];
    if (!ws.length) return { status: "nothing is running" };
    for (const w of ws) await ctx.api(`/p/chat/threads/${encodeURIComponent(w.thread)}/stop`, { json: { message: w.user } }).catch(() => {});
    return { status: "stop requested" };
  }
  ctx.on("item", ({ item }) => { if (s?.waiting.has(item?.id) && ENDED.includes(item.data?.status)) arrived(item); });
  function arrived(item) {
    const w = s.waiting.get(item.id); s.waiting.delete(item.id);
    mark("agent-reply", { reply: item.id, status: item.data.status, ms: Math.round(performance.now() - w.sent) });
    s.inbox.push(`Your work ${item.data.status === "done" ? "finished" : `ended (${item.data.status})`}. Tell the user the gist briefly, in the first person, as your own answer. The result:\n${forVoice(item.data.text, item.data.status)}`);
    flush(); idle();
  }
  // the agent's answers go in when nobody is speaking and no response runs
  function flush() {
    if (!s || !s.inbox.length || s.held || s.responding || s.speaking) return;
    for (const text of s.inbox.splice(0)) sendEv({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text }] } });
    s.releaseT = performance.now(); mark("inject");
    sendEv({ type: "response.create" });
  }
}
