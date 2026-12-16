// The modality bar: the one bottom bar every view shares (text, voice,
// images). It belongs to the shell, not to a view. Views offer targets;
// the bar sends what the person typed, said or attached to the focused one.
//
//   const bar = createBar(ctx)       the shell does this once; ctx.bar = bar
//   bar.offer({ id, label, send, shown?, placeholder?, busy?, pin?, sendPinned? }) -> withdraw()
//       pin() -> where a message started now should go ({target, thread, label}),
//         or null; sendPinned(pin, body) sends there even when another view or
//         thread is on screen by then (a voice message keeps the destination it
//         had when recording started, also when it is resent from the outbox)
//       send({ text, files, voice, mode?, recording?, clientId?, recordedAt? }) -> Promise   files = attached file ids,
//         voice = file id of a recording (or undefined); reject = not sent
//         recording = what the person saw and did while recording a voice
//         message (web/recctx.js; only with voice, feature recordingContext)
//         mode = "queue" | "now", only when busy() said a turn runs there:
//         a choice popover at the send button asked (Esc / Enter / outside = queue)
//       shown() -> whether the view is on screen now (default: always)
//   bar.focus(id)                     the target the bar talks to
//   bar.focused()                     its id
//   bar.pin()                         where a message sent now goes: {target, thread?, label} or null
//   bar.say(text, isError)            a line above the bar ("" clears)
//   bar.refresh()                     re-check which targets are shown
//   bar.onChange(fn)                  fn(focusedId, several) after a focus or
//                                     layout change; several = more than one
//                                     target on screen (mark the focused view)
//   bar.el                            the bar element (extensions may add rows)
//   bar.deliver({text, files, voice}) send to the focused target as if typed
//                                     (a Blackboard window: its parent's bar);
//                                     resolves to what the target's send()
//                                     returned (chat views: {user, reply})
//   bar.modality({ id, tip, icon, order?, onclick }) -> handle
//       a plugin's own modality button among attach / keyboard / mic
//       (icon = SVG markup; order: attach 10, keyboard 20, mic 40, default 30).
//       handle.live({ stop, stopTip?, extra? }) switches the bar into that
//       modality's live row (like recording: X left, level bars, a word and
//       the elapsed time centred, extra buttons right; the other buttons
//       hide; Esc or X calls stop); then handle.level(0..1), handle.word(text,
//       tone) (tone: "here" pink, "agent" purple, else grey), handle.end()
//       returns to the buttons.
//
// While more than one offered target is on screen (desktop: thread list and
// thread side by side), the bar names its target with the "you are here"
// accent; tapping the name switches to the next one shown.
// Keys: Alt+M type, Alt+V voice (again to send), Enter sends (Shift+Enter or
// a touch keyboard = new line). Paste or drop files (any type) anywhere; the
// + picker takes any file. Images show as thumbnails, other files as chips.
import { startRecording, MAX_SECONDS } from "./voice.js";
import { watchRecording } from "./recctx.js";

const svg = s => { const t = document.createElement("template"); t.innerHTML = s; return t.content.firstChild; };
const MIC = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
const SEND = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>';
const KEYS = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6 10h2M10 10h2M14 10h2M18 10h0M7 14h10"/></svg>';
const FILE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
const IMAGE = /^image\//;
const MAX_MB = 50; // the kernel takes requests up to 64 MB
const size = n => n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;

const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter(k => k != null && k !== false));
  return el;
};

// Send feedback: a soft two-note blip (Web Audio, no file). Off with
// localStorage "sleipnyr2.sounds" = "off".
let audioCtx = null;
function blip() {
  if (localStorage.getItem("sleipnyr2.sounds") === "off") return;
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const t = audioCtx.currentTime, o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = "sine"; o.frequency.setValueAtTime(660, t); o.frequency.exponentialRampToValueAtTime(990, t + 0.09);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.06, t + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.18);
  } catch { /* no audio: visual feedback only */ }
}

// Durable voice outbox: a recording is written to IndexedDB before anything
// is uploaded and removed only once the target accepted the message, so a
// reload (the update pill), a crash or a dropped connection cannot lose it.
const outbox = (() => {
  const open = () => new Promise((ok, no) => {
    const r = indexedDB.open("sleipnyr2-outbox", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("voice", { keyPath: "id" });
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  });
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((ok, no) => {
      const tx = db.transaction("voice", mode), q = fn(tx.objectStore("voice"));
      tx.oncomplete = () => { db.close(); ok(q?.result); }; tx.onerror = tx.onabort = () => { db.close(); no(tx.error); };
    });
  };
  // kind "text" = a typed message (with uploaded attachment ids) that failed to send
  const safe = async (fn, fallback) => { try { return await fn(); } catch (e) { console.warn("outbox:", e); return fallback; } };
  return {
    put: rec => safe(() => run("readwrite", s => s.put(rec))),
    del: id => safe(() => run("readwrite", s => s.delete(id))),
    all: () => safe(() => run("readonly", s => s.getAll()), []),
  };
})();

export function createBar(ctx, app) {
  const targets = new Map(); // id -> target, in offer order
  let current = "";
  const changes = new Set();
  const b = { pending: [], recording: null, sending: false, asking: null, textRec: null }; // pending = attachments {file, url, id, error, upload}; textRec = outbox copy of a typed message that failed

  // ------------------------------------------------------------ layout
  const tray = h("div", { class: "mb-tray", hidden: true });
  const note = h("div", { class: "mb-note", hidden: true });
  const to = h("button", { class: "mb-btn mb-to", type: "button", hidden: true, onclick: () => cycle() });
  const ta = h("textarea", { class: "mb-input", rows: 1, placeholder: `Message ${ctx.app?.agentName || "the agent"}`, enterkeyhint: "send" });
  // two pickers: phones only offer the gallery when the input asks for images
  const picker = h("input", { type: "file", multiple: true, hidden: true });
  const photos = h("input", { type: "file", accept: "image/*,video/*", multiple: true, hidden: true });
  // the phone's back camera straight away (desktops without one fall back to a file picker)
  const camera = h("input", { type: "file", accept: "image/*", capture: "environment", hidden: true });
  const choose = inp => { pick.hidden = true; inp.click(); };
  const pick = h("div", { class: "mb-pick", hidden: true },
    h("button", { class: "mb-btn", type: "button", "data-tip": "Pick photos or screenshots from the gallery", "aria-label": "Photos", onclick: () => choose(photos) }, "Photos"),
    h("button", { class: "mb-btn", type: "button", "data-tip": "Take a photo with the camera", "aria-label": "Camera", onclick: () => choose(camera) }, "Camera"),
    h("button", { class: "mb-btn", type: "button", "data-tip": "Pick any file", "aria-label": "Files", onclick: () => choose(picker) }, "Files"));
  const attach = h("button", { class: "mb-btn mb-attach", type: "button", "data-k-id": "bar-attach", "data-k-kind": "modality", "data-k-label": "Attach", "data-tip": "Attach photos, a camera shot or files", "aria-label": "Attach photos, a camera shot or files", onclick: () => { pick.hidden = !pick.hidden; } }, "+");
  const lvBars = [0, 1, 2, 3, 4].map(() => h("u"));
  const recAttach = h("button", { class: "mb-btn mb-attach mb-rec-attach", type: "button", "data-tip": "Attach photos, a camera shot or files", "aria-label": "Attach photos, a camera shot or files", onclick: () => { pick.hidden = !pick.hidden; } }, "+");
  const recTime = h("b", {}, "0:00"), recHint = h("small", {}, "recording");
  const recBar = h("div", { class: "mb-rec", hidden: true },
    h("button", { class: "mb-btn", type: "button", "data-tip": "Discard recording", "aria-label": "Discard recording", onclick: () => stopVoice(false) }, "✕"),
    h("span", { class: "mb-dot", "aria-hidden": "true" }), recTime, h("span", { class: "mb-lv", "aria-hidden": "true" }, lvBars), recHint, recAttach);
  // each mode hides behind a button (text, voice); tooltips on hover / long-press
  const mic = h("button", { class: "mb-btn mb-ic mb-mic", type: "button", "data-k-id": "bar-mic", "data-k-kind": "modality", "data-k-label": "Voice message", "data-tip": "Voice message (Alt+V)", "aria-label": "Voice message", onclick: () => toggleVoice() }, svg(MIC));
  const keys = h("button", { class: "mb-btn mb-ic mb-keys", type: "button", "data-k-id": "bar-keys", "data-k-kind": "modality", "data-k-label": "Type a message", "data-tip": "Type a message (Alt+M)", "aria-label": "Type a message", onclick: () => openText() }, svg(KEYS));
  const send = h("button", { class: "mb-btn mb-ic mb-send", type: "submit", "data-tip": "Send (Enter)", "aria-label": "Send" }, svg(SEND));
  const close = h("button", { class: "mb-btn mb-close", type: "button", "data-tip": "Close the text field", "aria-label": "Close the text field", onclick: () => closeText() }, "✕");
  const modes = h("div", { class: "mb-modes" }, attach, keys, mic);
  // a plugin modality while it runs (hands-free talk): one live row, see modality()
  const liveBars = [0, 1, 2, 3, 4].map(() => h("u"));
  const liveTime = h("b", {}, "0:00"), liveWord = h("small", {}, "");
  const liveStop = h("button", { class: "mb-btn", type: "button", "aria-label": "Stop", onclick: () => endLive(true) }, "✕");
  const liveExtra = h("span", { class: "mb-live-x" });
  const liveRow = h("div", { class: "mb-live", role: "status", "aria-live": "polite", hidden: true },
    liveStop, h("span", { class: "mb-live-mid" }, h("span", { class: "mb-lv", "aria-hidden": "true" }, liveBars), liveWord, liveTime), liveExtra);
  // sending while the target is busy: queue it (default) or send it now; anchored at the send button
  const queueBtn = h("button", { class: "mb-btn mb-def", type: "button", "data-tip": "Runs after the current answer (Enter, Esc)", onclick: () => answer("queue") }, "Queue");
  const nowBtn = h("button", { class: "mb-btn", type: "button", "data-tip": "Adds it to the running answer if the agent can take it, else stops that answer and sends this one at once",
    onclick: () => answer("now") }, "Send now");
  const when = h("div", { class: "mb-when", role: "dialog", "aria-label": `${ctx.app?.agentName || "The agent"} is still busy`, hidden: true }, queueBtn, nowBtn);
  // phone: the bar's target as a small line above the icons (the PC shows .mb-to)
  const where = h("div", { class: "mb-where", hidden: true });
  const form = h("form", { class: "mb", onsubmit: e => { e.preventDefault(); sendNow(); } },
    tray, note, pick, where, h("div", { class: "mb-row" }, to, modes, close, ta, recBar, liveRow, send, when), picker, photos, camera);

  const say = (text, isError) => { note.hidden = !text; note.textContent = text || ""; note.classList.toggle("bad", !!isError); };

  // ------------------------------------------------------------ targets
  const isShown = t => { try { return !t.shown || !!t.shown(); } catch { return false; } };
  const shownTargets = () => [...targets.values()].filter(isShown);
  function drawTarget() {
    const t = targets.get(current), many = shownTargets().length > 1;
    to.hidden = !t || !many;
    where.hidden = !t || !ctx.feature?.("phoneTarget");
    if (t) {
      to.textContent = t.label?.() ?? t.id;
      where.textContent = to.textContent; where.dataset.tip = `Talking to: ${to.textContent}`;
      to.dataset.tip = `Talking to: ${to.textContent}. Tap to switch`;
      to.setAttribute("aria-label", to.dataset.tip);
      ta.placeholder = t.placeholder?.() || `Message ${ctx.app?.agentName || "the agent"}`;
    }
    form.dataset.target = current;
    for (const fn of changes) try { fn(current, many); } catch (e) { console.error(e); }
  }
  function focus(id) { if (targets.has(id)) { current = id; drawTarget(); } }
  function cycle() {
    const list = shownTargets(), i = list.findIndex(t => t.id === current);
    if (list.length > 1) focus(list[(i + 1) % list.length].id);
  }
  function offer(t) {
    targets.set(t.id, t);
    if (!current) current = t.id;
    drawTarget();
    return () => { targets.delete(t.id); if (current === t.id) current = targets.keys().next().value || ""; drawTarget(); };
  }
  addEventListener("resize", () => drawTarget());

  // the focused target; when it is off screen (phone), the one that is shown
  const aim = () => { const cur = targets.get(current); return cur && isShown(cur) ? cur : shownTargets()[0] || cur; };
  async function deliver(input) {
    const t = aim();
    if (!t) throw new Error("nothing on screen takes input");
    return t.send(input);
  }

  // where a message started now goes: the focused target's pin (chat: that thread)
  const pinNow = () => { const t = aim(); try { const p = t?.pin?.(); return p ? { ...p, target: t.id } : null; } catch { return null; } };
  const samePin = (a, b) => !!a && !!b && a.target === b.target && (a.thread || "") === (b.thread || "");
  // a stored message goes to its pin, else (a target without pins) to what is focused now
  async function deliverRec(r, body, here = false) {
    if (r.pin && !here) {
      let t = targets.get(r.pin.target);
      for (let i = 0; !t?.sendPinned && i < 30; i++) { await new Promise(ok => setTimeout(ok, 500)); t = targets.get(r.pin.target); } // page still mounting
      if (!t?.sendPinned) throw new Error("that conversation is not open on this page");
      return t.sendPinned(r.pin, body);
    }
    return deliver(body);
  }

  // "" = the target is idle (no choice), else what the user picked; nothing they send is ever lost
  // pin: a pinned message asks only while its own thread is the one on screen
  function whenMode(pin) {
    let busy = false;
    if (pin && !samePin(pin, pinNow())) return Promise.resolve("");
    try { busy = !!aim()?.busy?.(); } catch { /* treat as idle */ }
    if (!busy) return Promise.resolve("");
    when.hidden = false; queueBtn.focus({ preventScroll: true });
    return new Promise(res => { b.asking = res; });
  }
  function answer(mode) {
    const res = b.asking;
    if (!res) return;
    b.asking = null; when.hidden = true;
    res(mode);
  }
  addEventListener("keydown", e => {
    if (!b.asking || (e.key !== "Escape" && e.key !== "Enter")) return;
    if (e.key === "Enter" && document.activeElement === nowBtn) return; // the focused button decides
    e.preventDefault(); e.stopPropagation(); answer("queue");
  }, true);
  addEventListener("pointerdown", e => { if (b.asking && !when.contains(e.target)) answer("queue"); }, true);

  // ------------------------------------------------------------ plugin modalities
  let live = null; // {stop, t0, timer} while a plugin modality runs
  function modality(m) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(m.id || "")) throw new Error("bad modality id");
    const btn = h("button", { class: "mb-btn mb-ic mb-mod", type: "button", "data-mod": m.id, "data-tip": m.tip, "aria-label": m.tip,
      "data-k-id": `bar-${m.id}`, "data-k-kind": "modality", "data-k-label": m.tip, onclick: () => m.onclick?.() }, svg(m.icon));
    btn.style.order = String(m.order ?? 30);
    modes.append(btn);
    const handle = {
      el: btn,
      live({ stop, stopTip, extra = [] }) {
        endLive(false);
        live = { stop, t0: Date.now(), timer: setInterval(() => { liveTime.textContent = clock((Date.now() - live.t0) / 1000); }, 500) };
        liveTime.textContent = "0:00"; liveWord.textContent = ""; delete liveRow.dataset.tone;
        liveStop.dataset.tip = stopTip || "Stop"; liveStop.setAttribute("aria-label", liveStop.dataset.tip);
        liveExtra.replaceChildren(...extra); handle.level(0);
        pick.hidden = true; closeText();
        form.classList.add("live"); liveRow.hidden = false;
      },
      level: v => { liveBars.forEach((u, i) => { u.style.transform = `scaleY(${Math.max(0.15, Math.min(1, v * SHAPE[i]))})`; }); },
      word: (text, tone) => { liveWord.textContent = text || ""; if (tone) liveRow.dataset.tone = tone; else delete liveRow.dataset.tone; },
      end: () => endLive(false),
    };
    return handle;
  }
  // stop = the person ended it (X / Esc): the plugin's stop runs, which calls end()
  function endLive(byPerson) {
    const l = live; if (!l) return;
    if (byPerson) { try { l.stop(); } catch (e) { console.error(e); } }
    if (live !== l) return; // stop() already ended it
    clearInterval(l.timer); live = null;
    form.classList.remove("live"); liveRow.hidden = true; liveExtra.replaceChildren();
  }
  addEventListener("keydown", e => { if (e.key === "Escape" && live && !b.asking) { e.preventDefault(); endLive(true); } });

  // ------------------------------------------------------------ attachments
  function addFiles(files) {
    for (const file of files) {
      if (file.size > MAX_MB * 1048576) { say(`${file.name || "That file"} is too big to attach (${size(file.size)}; limit ${MAX_MB} MB).`, true); continue; }
      const p = { file, url: IMAGE.test(file.type) ? URL.createObjectURL(file) : "", id: "", error: "" };
      b.pending.push(p);
      p.upload = ctx.upload(file).then(it => { p.id = it.id; }, e => { p.error = e.message; drawTray(); });
    }
    drawTray();
  }

  function drawTray() {
    tray.hidden = !b.pending.length; form.classList.toggle("has-files", !!b.pending.length);
    tray.replaceChildren(...b.pending.map(p => {
      const what = p.url ? "image" : "file";
      const rm = h("button", { class: "mb-btn", type: "button", "data-tip": `Remove ${what}`, "aria-label": `Remove ${what}`, onclick: () => {
        b.pending = b.pending.filter(x => x !== p); if (p.url) URL.revokeObjectURL(p.url); drawTray();
      } }, "✕");
      return p.url
        ? h("figure", { class: p.error ? "bad" : "" }, h("img", { src: p.url, alt: "image to send" }), rm)
        : h("figure", { class: "mb-chip" + (p.error ? " bad" : ""), "data-tip": `${p.file.name || "file"} (${size(p.file.size)})` },
          svg(FILE), h("span", {}, p.file.name || "file"), h("small", {}, size(p.file.size)), rm);
    }));
  }

  // tap-time feedback: blip + a pulse class on the bar; the message then slides in (the view's part)
  function sentFx() {
    blip();
    form.classList.remove("sent"); void form.offsetWidth; form.classList.add("sent");
    setTimeout(() => form.classList.remove("sent"), 1000);
  }

  function openText() { if (live) return; form.classList.add("typing"); ta.focus(); }
  function closeText() { if (!ta.value.trim()) { form.classList.remove("typing"); ta.blur(); } }
  ta.addEventListener("blur", () => setTimeout(() => { if (!ta.value.trim() && document.activeElement !== ta) form.classList.remove("typing"); }, 150));

  addEventListener("paste", e => {
    if (e.target !== ta && e.target.closest?.("input, textarea")) return;
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    addFiles(files.map((f, i) => f.name && f.name !== "image.png" ? f
      : new File([f], `pasted-${Date.now()}${i ? "-" + i : ""}.${(f.type.split("/")[1] || "png").replace("jpeg", "jpg")}`, { type: f.type })));
  });
  for (const inp of [picker, photos, camera]) inp.addEventListener("change", () => { addFiles([...inp.files]); inp.value = ""; });
  addEventListener("pointerdown", e => { if (!pick.hidden && !pick.contains(e.target) && !attach.contains(e.target) && !recAttach.contains(e.target)) pick.hidden = true; });
  addEventListener("keydown", e => { if (e.key === "Escape") pick.hidden = true; });
  // drop anywhere in the app: the whole screen shows the drop hint
  app.addEventListener("dragover", e => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); app.classList.add("mb-drop"); } });
  app.addEventListener("dragleave", e => { if (!app.contains(e.relatedTarget)) app.classList.remove("mb-drop"); });
  app.addEventListener("drop", e => {
    app.classList.remove("mb-drop");
    if (!e.dataTransfer.files.length) return;
    e.preventDefault(); addFiles([...e.dataTransfer.files]);
  });

  // ------------------------------------------------------------ sending
  const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, innerHeight * 0.4) + "px"; };
  ta.addEventListener("input", grow);
  ta.addEventListener("keydown", e => {
    const touch = matchMedia("(pointer: coarse)").matches;
    if (e.key === "Enter" && !e.shiftKey && !touch && !e.isComposing) { e.preventDefault(); sendNow(); }
  });

  async function sendNow() {
    if (b.recording) return stopVoice(true);
    const text = ta.value.trim();
    if (b.sending || b.asking || (!text && !b.pending.length)) return;
    const mode = await whenMode();
    b.sending = true; form.classList.add("busy"); say(""); sentFx();
    const tid = b.textRec?.id || `t${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, tpin = pinNow();
    try {
      await Promise.all(b.pending.map(p => p.upload));
      const failed = b.pending.find(p => p.error);
      if (failed) throw new Error(`upload of ${failed.file.name || "a file"} failed: ${failed.error}`);
      await deliver({ text, files: b.pending.map(p => p.id), clientId: tid, ...(mode ? { mode } : {}) });
      if (b.textRec) { forget(b.textRec); b.textRec = null; }
      ta.value = ""; grow(); if (document.activeElement !== ta) form.classList.remove("typing");
      b.pending.forEach(p => p.url && URL.revokeObjectURL(p.url)); b.pending = []; drawTray();
    } catch (e) {
      // never lost: the text stays in the field and is stored (this device + the server) until it goes through
      const rec = b.textRec || { id: tid, kind: "text", at: Date.now(), pin: tpin };
      Object.assign(rec, { text, files: b.pending.map(p => p.id).filter(Boolean), href: location.pathname + location.hash, target: current, mode: mode || "" });
      b.textRec = rec;
      keep(rec, e, `Not sent yet: ${e.message}. It retries by itself (kept)`, () => sendNow());
    }
    finally { b.sending = false; form.classList.remove("busy"); }
  }

  // ------------------------------------------------------------ never lose a message
  // A message that failed to send stays in the outbox (IndexedDB) and gets a
  // server copy (item type "unsent", marked sent:true once it went through),
  // with a Retry next to the error. Reloads retry it automatically.
  function keep(rec, err, text, retry) {
    rec.error = String(err?.message || err || "");
    outbox.put(rec);
    if (!rec.server) {
      const data = { kind: rec.kind || "voice", text: rec.text || "", files: rec.files || [], voice: rec.voice || null, href: rec.href, error: rec.error, at: Date.now() };
      ctx.api("/k/items", { json: { type: "unsent", data } }).then(it => { rec.server = it.id; outbox.put(rec); }).catch(() => { /* offline: this device keeps it */ });
    }
    say(text, true);
    note.append(" ", h("button", { type: "button", class: "mb-retry", "data-tip": "Try sending it again now",
      onclick: e => { e.currentTarget.disabled = true; retry(); } }, "Retry"));
  }
  function forget(rec) {
    outbox.del(rec.id);
    if (rec.server) ctx.api(`/k/items/${encodeURIComponent(rec.server)}`, { method: "PATCH", json: { sent: true } }).catch(() => {});
  }

  // ------------------------------------------------------------ voice
  const SHAPE = [0.55, 0.8, 1, 0.8, 0.55];
  async function toggleVoice() { if (live) return; b.recording ? stopVoice(true) : startVoice(); }

  const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  let left = Infinity;
  async function startVoice() {
    say(""); left = Infinity;
    const pin = pinNow(), at = Date.now(); // the destination is fixed when recording starts
    try {
      b.recording = "starting";
      const rec = await startRecording({
        onTick: s => {
          recTime.textContent = clock(s);
          left = MAX_SECONDS - s; // the last 30 s count down to the automatic send
          if (left <= 30) recHint.textContent = `sends in ${Math.max(0, Math.ceil(left))} s`;
        },
        onLevel: (lv, quiet) => {
          lvBars.forEach((u, i) => { u.style.transform = `scaleY(${Math.max(0.15, Math.min(1, lv * SHAPE[i] * (0.85 + Math.random() * 0.3)))})`; });
          recBar.classList.toggle("quiet", quiet);
          if (left > 30) recHint.textContent = quiet ? "no mic signal" : "recording";
        },
        onLimit: () => stopVoice(true), // the recorder stopped at its limit: send what we have
      });
      // what the person sees and does meanwhile goes with the message (Settings > Features)
      let watch = null;
      if (ctx.feature?.("recordingContext")) try { watch = watchRecording(ctx); } catch (e) { console.warn("recording context:", e); }
      b.recording = { stop: () => rec.stop(), cancel: () => { watch?.cancel(); return rec.cancel(); }, watch, pin, at };
      recTime.textContent = "0:00"; form.classList.add("rec"); recBar.hidden = false;
    } catch (e) { b.recording = null; say(e.message, true); }
  }

  async function stopVoice(save) {
    const rec = b.recording;
    if (!rec || rec === "starting") return;
    b.recording = null; form.classList.remove("rec"); recBar.hidden = true;
    const file = save ? await rec.stop() : await rec.cancel();
    let recording = null; // never let the context log stop a send
    if (save && rec.watch) try { recording = await Promise.race([rec.watch.stop(), new Promise(ok => setTimeout(() => ok(null), 1500))]); } catch (e) { console.warn("recording context:", e); }
    if (!file) return save && say("Nothing was recorded.", true);
    sentFx(); form.classList.add("sending");
    const files = b.pending; // attachments waiting in the tray go with the voice message
    const rec0 = { id: `v${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, blob: file, name: file.name, type: file.type,
      text: ta.value.trim(), href: location.pathname + location.hash, target: current, voice: null, files: [], mode: "",
      pin: rec.pin, at: rec.at, ...(recording ? { recording } : {}) };
    await outbox.put(rec0); // on disk first: a reload from here on loses nothing
    try {
      const voice = await ctx.upload(file);
      rec0.voice = voice.id; await outbox.put(rec0); // a retry skips the upload
      await Promise.all(files.map(p => p.upload));
      const failed = files.find(p => p.error);
      if (failed) throw new Error(`upload of ${failed.file.name || "a file"} failed: ${failed.error}`);
      rec0.files = files.map(p => p.id); await outbox.put(rec0);
      const mode = await whenMode(rec0.pin);
      rec0.mode = mode || ""; await outbox.put(rec0);
      await deliverRec(rec0, recBody(rec0));
      forget(rec0);
      form.classList.remove("sending");
      ta.value = ""; grow();
      files.forEach(p => p.url && URL.revokeObjectURL(p.url));
      b.pending = b.pending.filter(p => !files.includes(p)); drawTray();
    } catch (e) {
      form.classList.remove("sending");
      keep(rec0, e, `Voice message not sent: ${e.message} (kept; it also retries on reload)`, () => resumeOutbox(true));
      // keep the clip reachable: offer it as a download
      note.append(" ", h("a", { href: URL.createObjectURL(file), download: file.name }, "save recording"));
    }
  }

  // Messages left in the outbox (the page went away mid-send, or the
  // connection was down): a pinned one goes to the thread it was recorded for,
  // whatever is on screen now; one without a pin waits until the same view is
  // on screen again. One older than STALE_MS is never sent silently: the bar
  // asks (Send / Send here / Save / Drop). The server drops repeats by clientId.
  const STALE_MS = 5 * 60e3;
  const atOf = r => r.at || Number(String(r.id).slice(1).split("-")[0]) || Date.now();
  const hhmm = t => { const d = new Date(t), now = new Date(); const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    return d.toDateString() === now.toDateString() ? hm : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${hm}`; };
  function recBody(r) {
    return { text: r.text || "", files: r.files || [], ...(r.voice ? { voice: r.voice } : {}), ...(r.mode ? { mode: r.mode } : {}),
      ...(r.recording ? { recording: r.recording } : {}), clientId: r.id, recordedAt: atOf(r) };
  }
  const decided = new Map(); // outbox id -> "send" (to its pin) | "here" (to what is on screen), this page load only
  function retryBtn() { note.append(" ", h("button", { type: "button", class: "mb-retry", "data-tip": "Try sending it again now", onclick: () => resumeOutbox(true) }, "Retry")); }
  function askAbout(r, why) {
    const what = r.kind === "text" ? "A message" : "A voice message";
    const dest = r.pin?.label ? ` for “${r.pin.label}”` : "";
    say(`${what}${dest} from ${hhmm(atOf(r))} was not sent${why ? ` (${why})` : ""}.`, true);
    const go = mode => e => { e.currentTarget.disabled = true; decided.set(r.id, mode); resumeOutbox(true); };
    const btn = (label, tip, onclick) => h("button", { type: "button", class: "mb-retry", "data-tip": tip, onclick }, label);
    if (r.pin) note.append(" ", btn("Send", `Send it now to ${r.pin.label ? `“${r.pin.label}”` : "where it was recorded"}, marked as late`, go("send")));
    if (!r.pin || !samePin(r.pin, pinNow())) note.append(" ", btn(r.pin ? "Send here" : "Send", "Send it now to the conversation on screen, marked as late", go("here")));
    if (r.blob) note.append(" ", h("a", { href: URL.createObjectURL(r.blob), download: r.name || "voice.webm", "data-tip": "Download the recording" }, "save"));
    note.append(" ", btn("Drop", "Remove it from this device's outbox (nothing is sent)", () => { forget(r); decided.delete(r.id); if (b.textRec?.id === r.id) b.textRec = null; say(""); resumeOutbox(); }));
  }
  let resuming = false;
  async function resumeOutbox(now = false) {
    if (resuming) return;
    resuming = true;
    try { await resumeAll(now); } finally { resuming = false; }
  }
  // A typed message that failed (b.textRec, its text still in the field) is
  // retried too; once it is through the field empties if it still holds it.
  const asked = new Set(); // asked about on this page: the timer does not ask again
  async function resumeAll(now) {
    if (b.sending) return;
    const recs = (await outbox.all()).map(r => r.id === b.textRec?.id ? b.textRec : r).sort((x, y) => x.id < y.id ? -1 : 1);
    for (const r of recs) {
      let pick = decided.get(r.id);
      if (!pick && Date.now() - atOf(r) > STALE_MS) { if (now || !asked.has(r.id)) { asked.add(r.id); askAbout(r, "the connection was down"); } return; }
      if (!pick && r.pin) pick = "send";
      if (!pick) { // no pin (a view without pins): only into the same view, never silently elsewhere
        const t0 = Date.now();
        while (!(aim() && r.href === location.pathname + location.hash && (!r.target || r.target === current))) {
          if (now || Date.now() - t0 > 15000) { askAbout(r, "another view is on screen"); return; }
          await new Promise(ok => setTimeout(ok, 500));
        }
        pick = "here";
      }
      try {
        say(r.kind === "text" ? "Sending a message that did not go through…" : "Sending a voice message that was interrupted…");
        if (r.kind !== "text" && !r.voice) { r.voice = (await ctx.upload(new File([r.blob], r.name, { type: r.type }))).id; await outbox.put(r); }
        await deliverRec(r, recBody(r), pick === "here");
        forget(r); decided.delete(r.id); say("");
        if (r === b.textRec) { b.textRec = null; if (ta.value.trim() === (r.text || "").trim()) { ta.value = ""; grow(); } }
      } catch (e) { say(`${r.kind === "text" ? "Message" : "Voice message"} still not sent: ${e.message} (kept)`, true); retryBtn(); return; }
    }
  }
  setTimeout(resumeOutbox, 0);
  // phones often never fire "online": also retry when the event stream is
  // back, when the page is shown again, and every 20 s
  addEventListener("online", () => resumeOutbox());
  ctx.onReconnect?.(() => resumeOutbox());
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") resumeOutbox(); });
  setInterval(() => { if (document.visibilityState === "visible") resumeOutbox(); }, 20000);

  addEventListener("keydown", e => {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    if (k === "v") { e.preventDefault(); toggleVoice(); }
    else if (k === "m") { e.preventDefault(); openText(); }
  });

  return { el: form, offer, focus, focused: () => current, pin: pinNow, say, refresh: drawTarget, deliver, modality, outbox,
    onChange: fn => { changes.add(fn); return () => changes.delete(fn); } };
}

// Themed tooltips for every [data-tip] in the app: hover on a mouse, hold on
// touch (the hold does not also tap). Placed above the element, or below it
// when that would leave the screen (header buttons).
export function tooltips(scope) {
  const tip = h("div", { class: "k-tip", role: "tooltip", hidden: true });
  document.body.append(tip);
  let tipTimer = 0, held = false;
  const showTip = el => {
    tip.textContent = el.dataset.tip; tip.hidden = false;
    const r = el.getBoundingClientRect(), w = tip.offsetWidth;
    tip.style.left = Math.max(4, Math.min(innerWidth - w - 4, r.left + r.width / 2 - w / 2)) + "px";
    const above = r.top - tip.offsetHeight - 6;
    tip.style.top = (above >= 4 ? above : r.bottom + 6) + "px";
  };
  const hideTip = () => { clearTimeout(tipTimer); tip.hidden = true; };
  scope.addEventListener("pointerover", e => { const el = e.target.closest("[data-tip]"); if (el && e.pointerType === "mouse") { clearTimeout(tipTimer); tipTimer = setTimeout(() => showTip(el), 350); } });
  scope.addEventListener("pointerout", e => { if (e.pointerType === "mouse") hideTip(); });
  let start = null; // a hold is a tooltip, a drag (resizing the embedded chat, scrolling) is not
  scope.addEventListener("pointerdown", e => { const el = e.target.closest("[data-tip]"); held = false; start = [e.clientX, e.clientY]; if (el && e.pointerType !== "mouse") tipTimer = setTimeout(() => { held = true; showTip(el); }, 450); });
  scope.addEventListener("pointermove", e => { if (start && e.buttons && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 8) { start = null; held = false; hideTip(); } });
  scope.addEventListener("pointerup", e => { if (e.pointerType !== "mouse") { clearTimeout(tipTimer); if (held) setTimeout(hideTip, 1200); } });
  scope.addEventListener("pointercancel", hideTip);
  scope.addEventListener("contextmenu", e => { if (e.target.closest("[data-tip]")) e.preventDefault(); });
  scope.addEventListener("click", e => { if (held) { held = false; e.preventDefault(); e.stopPropagation(); } }, true);
}
