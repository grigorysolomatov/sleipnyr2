// Secure drop: draws the box for [[drop:<id>]] in an agent's reply. What is
// typed goes only to /p/drop, never into the message bar, its outbox or the
// chat. One element per drop, kept across redraws so typing is never lost.
const API = "/p/drop/drops";
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v);
  el.append(...kids);
  return el;
};

export function extend(host, ctx) {
  if (!host?.widget) return;
  const boxes = new Map(); // id -> {el, set, load}
  const agent = ctx.app.agentName;

  function make(id) {
    let files = [], state = "";
    const el = h("section", { class: "dr", "aria-label": "Secure drop" });
    const title = h("b", {}), note = h("p", { class: "dr-note", role: "status" });
    const ta = h("textarea", { class: "dr-in", rows: "2", placeholder: "Paste or type here", "aria-label": "Secret text",
      autocomplete: "off", autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
    const pick = h("input", { type: "file", multiple: "", hidden: "" });
    const list = h("ul", { class: "dr-files" });
    const show = h("button", { type: "button", class: "c-btn", "aria-pressed": "false", onclick: () => {
      const on = ta.classList.toggle("dr-plain"); show.textContent = on ? "Hide" : "Show"; show.setAttribute("aria-pressed", String(on)); } }, "Show");
    const add = h("button", { type: "button", class: "c-btn", onclick: () => pick.click() }, "Add file");
    const send = h("button", { type: "button", class: "c-btn dr-send", onclick: () => submit() }, "Send");
    const form = h("div", { class: "dr-form" }, ta, list, pick, h("div", { class: "dr-row" }, show, add, send));
    el.append(title, form, note);

    const ready = () => { send.disabled = state === "busy" || (!ta.value.trim() && !files.length); };
    const drawFiles = () => {
      list.replaceChildren(...files.map(f => h("li", {}, h("span", {}, f.name),
        h("button", { type: "button", class: "c-btn", "aria-label": `Remove ${f.name}`, onclick: () => { files = files.filter(x => x !== f); drawFiles(); } }, "✕"))));
      ready();
    };
    const addFiles = fs => { files = [...files, ...fs]; drawFiles(); };
    ta.addEventListener("input", ready);
    pick.addEventListener("change", () => { addFiles(pick.files); pick.value = ""; });
    // the message bar listens on the page for typing, pastes and dropped files: none of it may get there
    for (const ev of ["keydown", "keyup", "keypress", "paste", "dragover", "drop"]) el.addEventListener(ev, e => {
      e.stopPropagation();
      if (form.hidden) return;
      if (ev === "dragover") e.preventDefault();
      if (ev === "drop") { e.preventDefault(); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); }
      if (ev === "paste" && e.clipboardData?.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); }
    });

    function set(d) {
      if (state === "busy") return;
      const gone = d.status === "open" && d.expires < Date.now();
      title.textContent = d.label;
      form.hidden = d.status !== "open" || gone;
      note.textContent = d.status === "taken" ? `Delivered to ${agent}.` : d.status === "received" ? `Sent. Waiting for ${agent} to pick it up.`
        : gone ? `This box has expired. Ask ${agent} for a new one.` : d.note || "Stays out of the chat history.";
      ready();
    }
    async function submit() {
      if (state === "busy") return;
      const body = new FormData();
      body.append("text", ta.value);
      for (const f of files) body.append("file", f, f.name);
      state = "busy"; ready(); note.textContent = "sending…";
      try {
        const d = await ctx.api(`${API}/${encodeURIComponent(id)}`, { method: "POST", body, timeout: 120000 });
        ta.value = ""; files = []; state = ""; drawFiles(); set(d.data);
      } catch (e) { state = ""; ready(); note.textContent = `Not sent: ${e.message}`; }
    }
    const load = () => ctx.api(`${API}/${encodeURIComponent(id)}`).then(d => set(d.data), e => { form.hidden = true; title.textContent = "Secure drop"; note.textContent = `Not available: ${e.message}`; });
    ready(); load();
    return { el, set, load };
  }

  host.widget("drop", id => {
    let b = boxes.get(id);
    if (!b) boxes.set(id, b = make(id));
    const at = b.el.contains(document.activeElement) ? document.activeElement : null;
    if (at) requestAnimationFrame(() => at.focus({ preventScroll: true })); // moved into the redrawn message
    return b.el;
  });
  ctx.on("item", ({ item }) => { if (item?.type === "drop") boxes.get(item.id)?.set(item.data); });
  ctx.onReconnect?.(() => { for (const b of boxes.values()) b.load(); });
}
