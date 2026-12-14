// The chat panel for network games. Everything here is display and input:
// the host's relay, filter and rate limit live in multiplayer.js and
// chat-host.js, and the words are checked by chat-core.js. Messages are drawn
// with textContent only, never innerHTML.

import { CHAT_MAX, CHAT_KEEP, QUICK_CHAT, cleanChat, chatEnabled, setChatEnabled } from "./chat-core.js";
import { hydrateIcons } from "./ui.js";

const COUNTER_FROM = 100; // the counter shows from here to CHAT_MAX

let hooks = { send() {}, kick() {} };
let els = null;
let messages = []; // { from, name, text, mine, system }
let peers = []; // { id, name, self, kickId }
let peerSig = "";
let session = null;
let active = false;
let canKick = false;
let open = false;
let unread = 0;
let muted = new Set(); // seat ids, this session only, this device only

const make = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};

function build() {
  const btn = make("button", "icon-btn chat-btn hidden");
  btn.type = "button";
  btn.setAttribute("aria-label", "Chat");
  btn.setAttribute("aria-expanded", "false");
  const ico = make("span");
  ico.dataset.icon = "chat";
  const badge = make("span", "chat-badge hidden");
  btn.append(ico, badge);

  const panel = make("section", "chat-panel glass hidden");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Chat");

  const head = make("div", "chat-head");
  const title = make("h2", "chat-title", "Chat");
  const close = make("button", "icon-btn small");
  close.type = "button";
  close.setAttribute("aria-label", "Close chat");
  const closeIco = make("span");
  closeIco.dataset.icon = "close";
  close.append(closeIco);
  head.append(title, close);

  const people = make("ul", "chat-peers");
  const log = make("div", "chat-log");
  log.setAttribute("role", "log");
  log.setAttribute("aria-live", "polite");
  log.tabIndex = 0;

  const quick = make("div", "chat-quick");
  for (const text of QUICK_CHAT) {
    const chip = make("button", "chip chip-btn", text);
    chip.type = "button";
    chip.addEventListener("click", () => send(text));
    quick.append(chip);
  }

  const form = make("form", "chat-form");
  form.autocomplete = "off";
  const input = make("input", "field chat-input");
  input.type = "text";
  input.maxLength = CHAT_MAX;
  input.placeholder = "Say something";
  input.setAttribute("aria-label", "Message");
  input.enterKeyHint = "send";
  const counter = make("span", "chat-counter hidden");
  counter.setAttribute("aria-hidden", "true");
  const sendBtn = make("button", "btn btn-primary", "Send");
  sendBtn.type = "submit";
  form.append(input, counter, sendBtn);

  const off = make("button", "chat-off", "Turn chat off");
  off.type = "button";

  panel.append(head, people, log, quick, form, off);
  document.body.append(btn, panel);
  hydrateIcons(btn);
  hydrateIcons(panel);

  btn.addEventListener("click", () => setOpen(!open));
  close.addEventListener("click", () => setOpen(false));
  off.addEventListener("click", () => {
    setChatEnabled(false);
    setOpen(false);
    render();
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    send(input.value);
    input.value = "";
    updateCounter();
  });
  input.addEventListener("input", updateCounter);
  // Typing here is never a game shortcut, and Escape closes the panel.
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") setOpen(false);
  });

  els = { btn, badge, panel, people, log, input, counter };
}

function updateCounter() {
  const left = CHAT_MAX - [...els.input.value].length;
  const show = CHAT_MAX - left >= COUNTER_FROM;
  els.counter.classList.toggle("hidden", !show);
  els.counter.textContent = String(left);
}

function setOpen(next) {
  open = next && active && chatEnabled();
  if (open) unread = 0;
  render();
  if (open) {
    els.log.scrollTop = els.log.scrollHeight;
    els.input.focus();
  } else if (next === false) {
    els.btn.focus?.();
  }
}

function send(text) {
  if (!active || !chatEnabled()) return;
  const clean = cleanChat(text);
  if (clean === null) return;
  hooks.send(clean);
}

function push(entry) {
  messages.push(entry);
  if (messages.length > CHAT_KEEP) messages = messages.slice(-CHAT_KEEP);
  if (!entry.mine && !entry.system && !open) unread++;
  renderLog(true);
  renderBadge();
}

function renderBadge() {
  els.badge.classList.toggle("hidden", unread === 0);
  els.badge.textContent = unread > 9 ? "9+" : String(unread);
  els.btn.setAttribute("aria-label", unread ? `Chat, ${unread} unread` : "Chat");
}

function renderLog(follow) {
  const log = els.log;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  log.replaceChildren();
  for (const m of messages) {
    if (!m.system && muted.has(m.from)) continue;
    const line = make("p", m.system ? "chat-line chat-system" : m.mine ? "chat-line chat-me" : "chat-line");
    if (m.system) {
      line.textContent = m.text;
    } else {
      line.append(make("span", "chat-name", `${m.name}: `), make("span", "chat-text", m.text));
    }
    log.append(line);
  }
  if (follow && atBottom) log.scrollTop = log.scrollHeight;
}

function renderPeers() {
  const others = peers.filter((p) => !p.self);
  els.people.replaceChildren();
  els.people.classList.toggle("hidden", others.length === 0);
  for (const p of others) {
    const li = make("li", "chat-peer");
    li.append(make("span", "chat-peer-name", p.name));
    const mute = make("button", "chat-peer-btn", muted.has(p.id) ? "Unmute" : "Mute");
    mute.type = "button";
    mute.setAttribute("aria-pressed", String(muted.has(p.id)));
    mute.setAttribute("aria-label", `${muted.has(p.id) ? "Unmute" : "Mute"} ${p.name}`);
    mute.addEventListener("click", () => {
      if (muted.has(p.id)) muted.delete(p.id);
      else muted.add(p.id);
      renderPeers();
      renderLog(false);
    });
    li.append(mute);
    if (canKick && p.kickId) {
      const kick = make("button", "chat-peer-btn chat-kick", "Remove");
      kick.type = "button";
      kick.setAttribute("aria-label", `Remove ${p.name} from the game`);
      kick.addEventListener("click", () => {
        if (window.confirm(`Remove ${p.name}?`)) hooks.kick(p.kickId);
      });
      li.append(kick);
    }
    els.people.append(li);
  }
}

function render() {
  const on = chatEnabled();
  els.btn.classList.toggle("hidden", !(active && on));
  els.panel.classList.toggle("hidden", !(open && active && on));
  els.btn.setAttribute("aria-expanded", String(open && active && on));
  document.body.classList.toggle("chat-open", open && active && on);
  renderBadge();
  renderSetting();
}

function renderSetting() {
  const sw = document.querySelector("[data-chat-setting]");
  if (!sw) return;
  const on = chatEnabled();
  sw.setAttribute("aria-checked", String(on));
  sw.querySelector(".switch-state").textContent = on ? "On" : "Off";
}

/* ---- for multiplayer.js ---- */

export function initChat(next) {
  hooks = next;
  build();
  const sw = document.querySelector("[data-chat-setting]");
  sw?.addEventListener("click", () => {
    setChatEnabled(!chatEnabled());
    if (!chatEnabled()) setOpen(false);
    render();
  });
  render();
}

// Called often; cheap when nothing changed. `key` names the session: a new one
// starts with an empty panel. `on` is whether the connection is up now.
export function syncChat({ key, on, list, kickable }) {
  if (!els) return;
  if (key !== session) {
    session = key;
    messages = [];
    muted = new Set();
    unread = 0;
    open = false;
    peerSig = "";
    renderLog(false);
  }
  active = Boolean(key) && on;
  canKick = Boolean(kickable);
  const sig = JSON.stringify([list, canKick]);
  if (sig !== peerSig) {
    peerSig = sig;
    peers = list;
    renderPeers();
  }
  if (!active) open = false;
  render();
}

// A relayed message. Own messages are those from this device's seat.
export function receiveChat({ from, name, text }, mine) {
  if (!els || !chatEnabled()) return;
  if (typeof from !== "string" || typeof name !== "string" || typeof text !== "string") return;
  // Cleaned again here; the host already did, and a bad host does not matter more.
  const clean = cleanChat(text);
  if (clean === null || muted.has(from)) return;
  push({ from, name: name.slice(0, 30), text: clean, mine });
}

export function chatNotice(text) {
  if (!els || !chatEnabled()) return;
  push({ system: true, text });
}
