// Network games: one device hosts and the other joins with a six character
// code, over net.js. The host is authoritative, per STUN-p2p-spec.md: the
// guest sends what it wants to do, the host applies it and sends the whole
// game back, 20 times a second and on every change. The guest shows nothing as
// done until a snapshot says so.
//
// Messages, beyond the spec's hello, state, bye and full:
//
//   { type: "move", cell, ply }       guest to host, one move
//   { type: "resign", ply }           guest to host
//   { type: "takeback", ply }         guest to host, asking to undo
//   { type: "takeback-cancel" }       guest to host, withdrawing that
//   { type: "takeback-answer", yes }  guest to host, on the host's request
//   { type: "ping" }                  guest to host, the guest's heartbeat
//   { type: "chat", text }            guest to host, raw text for the host to clean
//   { type: "chat", from, name, text } host to everyone, cleaned, names the host's own
//   { type: "chatSlow" }              host to one guest, over the rate limit
//   { type: "kicked" }                host to a guest it removed
//
// `ply` is the number of moves the guest saw when it acted. A message about
// a game that has moved on since is ignored, and the next snapshot heals it.
//
// Joining follows CFTURN-p2p-spec.md: a direct, STUN only attempt first, and
// if that reports unreachable, one more attempt through the Cloudflare relay.
// The guest stays "connecting" across the switch. A relay that cannot be had
// (switched off, rate limited, offline) ends in the same unreachable message
// as the STUN only build.

import {
  Host,
  Guest,
  generateCode,
  isValidCode,
  normaliseCode,
  getRelayIceServers,
  isRelayed,
  CODE_LENGTH,
  PROTOCOL_VERSION,
  RELAY_TIMEOUT_MS,
} from "./net.js";
import * as game from "./game.js";
import { validEnd, MAX_PLIES } from "./record.js";
import { qrToSvg } from "./qr.js";
import { copyText, hydrateIcons, store } from "./ui.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { clientKey } from "./api.js";
import { getSettings } from "./settings.js";
import { makeRelay, makeBanList, loadBannedPids, saveBannedPids, clearBannedPids } from "./chat-host.js";
import { rememberMatch, recallMatch, forgetMatch } from "./match-resume.js";
import { initChat, syncChat, receiveChat, chatNotice } from "./chat.js";
import { validPlayerId } from "./player-id.js";

const HOST_CODE_KEY = "oxogame.hostCode";
const LAST_CODE_KEY = "oxogame.lastCode";
// sessionStorage: who holds the guest seat on this code, so a host reload
// does not hand it to a third device. { code, pid, at }
const SEAT_KEY = "oxogame.seat";
const SEAT_TTL_MS = 15 * 60 * 1000;
// sessionStorage: the code that last needed the relay, so a reconnect in this
// tab goes straight to it instead of failing the direct path for 15 seconds.
const RELAY_KEY = "oxogame.relayCode";
// Relay credentials are fetched ahead while a slow direct attempt runs.
const PREFETCH_AFTER_MS = 5000;
const SNAPSHOT_MS = 50;
// Silence checks and the guest's bar need nothing like the snapshot rate.
const TICK_MS = 250;
const PING_MS = 1000;
const HOST_SILENCE_MS = 8000;
// Time, not missed snapshots: at 20 a second a few missed ones is an
// ordinary wifi stall, and a background host tab only ticks once a second.
const GUEST_STALE_MS = 2000;
// No snapshot this long: the host is gone, so hang up and rejoin the code.
const HOST_GONE_MS = 8000;
const REJOIN_DELAYS_MS = [1500, 3000, 5000];
const REJOIN_GIVE_UP_MS = 120000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isCell = (n) => Number.isInteger(n) && n >= 0 && n < 25;

// Online matches: one host and one guest, as Host({ maxGuests: 1 }) allows.
const MATCH_SIZE = 2;
const MATCH_HOST_WAIT_MS = 30000;
const MATCH_JOIN_RETRY_MS = 2000;
const MATCH_JOIN_WINDOW_MS = 20000;
const RESUME_RETRY_MS = 2000;
const RESUME_WINDOW_MS = 20000;
const DEFAULT_NOTE = "Works best with both devices on the same wifi, or one sharing a hotspot with the other.";
const OPTION_LABELS = { board: "Board", hostPlays: "Host plays as" };

const $ = (id) => document.getElementById(id);

let role = null; // "host" | "guest" | null
let host = null;
let guest = null;
let code = "";
// host: the next game. seed is a pasted one, or null for the server to
// pick; size the board; side "x", "o" or null for the seed's.
let plan = null;
let netGame = 0;
let startingGame = false;
let retriedTaken = false;
let lastHeard = 0;
let lastState = 0;
let reconnects = 0;
let connectedAt = 0;
// guest: set while rejoining a host that went away mid-game.
let hostGone = null; // { since, tries, timer }
let wakeLock = null;
// guest: which attempt is running, and the relay bookkeeping around it.
let mode = "direct"; // "direct" | "relay"
let attemptId = 0;
let fetchingRelay = false;
let viaRelay = false;
let prefetch = null;
let prefetchTimer = null;
// Online match: the search, the match being played (null for a hosted or
// joined code), and the options to search again with.
let search = null;
let matchInfo = null; // { code, role, players, settings, startedAt }
let matchNext = null;
let matchTimer = null;
let joinRetryTimer = null;
let searchClock = null;
let retryIsSearch = false;
// After a reload: hosting a match's code as an ordinary party, or rejoining it.
// borrowedCode: this host's code is not the player's own stored one.
let borrowedCode = false;
let resumeUntil = 0;
let resumeJoin = null; // { code, startedAt } for a guest rejoining after a reload
// Chat: the host's filter and rate limit, one per hosting session.
let relay = makeRelay();

/* ---- the adapter game.js calls ---- */

const adapter = {
  connected() {
    if (role === "host") return Boolean(host && host.links.size > 0);
    if (role === "guest") return guest?.status === "connected" && Date.now() - lastState < GUEST_STALE_MS * 3;
    return false;
  },
  changed() {
    if (role === "host") broadcast();
    renderBar();
  },
  host(next) {
    startHosting(next);
  },
  sendMove(cell) {
    guest?.send({ type: "move", cell, ply: game.current()?.moves.length ?? 0 });
  },
  resign() {
    guest?.send({ type: "resign", ply: game.current()?.moves.length ?? 0 });
  },
  requestTakeback() {
    const g = game.current();
    if (!g) return;
    if (role === "host") {
      game.setTakeback({ by: game.state().mySide });
      broadcast();
    } else {
      guest?.send({ type: "takeback", ply: g.moves.length });
    }
  },
  answerTakeback(yes) {
    const g = game.current();
    const pending = g?.takeback;
    if (!pending) return;
    const mine = pending.by === game.state().mySide;
    if (role === "host") {
      if (!mine && yes) game.takeBack(game.undoPlies(pending.by), pending.by);
      else game.setTakeback(null);
      broadcast();
    } else {
      guest?.send(mine ? { type: "takeback-cancel" } : { type: "takeback-answer", yes: Boolean(yes) });
    }
  },
  leave() {
    if (role === "host") stopHosting();
    else leaveGuest();
    matchInfo = null;
  },
  findMatch(next) {
    findMatch(next);
  },
  nextGame() {
    if (role !== "host" || !plan) return;
    // A fresh seed for every game after the first, picked by the server.
    plan.seed = null;
    startNetworkGame();
  },
};

/* ---- hosting ---- */

function readStored(key) {
  const value = store.get(key);
  return isValidCode(value) ? normaliseCode(value) : null;
}

function joinLink(c) {
  return `${location.origin}/?join=${c}`;
}

// `match`: an online match this device hosts, under the code the server gave
// it. That code is not the player's stored host code and never replaces it.
//
// `resume`: the same code reopened after a reload. From then on it is an
// ordinary party under a code that is not the player's own.
async function startHosting(next, { match = null, resume = null, plain = false } = {}) {
  closeAll();
  clearHostGone();
  role = "host";
  plan = { ...next };
  netGame = 0;
  matchInfo = match;
  retryIsSearch = false;
  // A reopened ordinary game keeps its own code, so it stays an ordinary host.
  borrowedCode = Boolean(match || (resume && !plain));
  resumeJoin = null;
  if (match || resume) {
    code = (match ?? { code: resume }).code;
  } else {
    code = readStored(HOST_CODE_KEY) ?? generateCode();
    store.set(HOST_CODE_KEY, code);
  }

  game.showPanel("net");
  $("hostView").classList.toggle("hidden", Boolean(match));
  if (!match) {
    $("hostCode").textContent = code;
    $("hostQr").innerHTML = qrToSvg(joinLink(code));
  }
  $("copyLinkLabel").textContent = "Copy link";
  $("newCodeBtn").classList.toggle("hidden", borrowedCode);
  $("netNote").textContent = resume ? `Reopened your ${plain ? "game" : "online match"}. Players can rejoin with code ${code}.` : DEFAULT_NOTE;
  $("netNote").classList.toggle("hidden", Boolean(match));
  forgetResumeUnless(code);
  $("netRetryBtn").classList.add("hidden");
  renderMatchView();
  setNetStatus(
    navigator.onLine === false
      ? "Network games need a connection to pair."
      : match
        ? "Waiting for your opponent to connect."
        : "Setting up the code."
  );
  if (match) {
    // Nobody in 30 seconds: stop and offer another search.
    clearTimeout(matchTimer);
    matchTimer = setTimeout(() => {
      if (matchInfo === match && role === "host" && !host?.links.size && !game.current()) {
        stopHosting();
        matchProblem("Nobody joined. Search again to find another match.");
      }
    }, MATCH_HOST_WAIT_MS);
  }

  relay = makeRelay();
  const seat = savedSeat(code);
  const mine = new Host({ maxGuests: 1, seatPid: seat, holdSeat: Boolean(seat) });
  mine.addEventListener("seat", () => host === mine && mine.holdSeat && saveSeat(mine));
  // The same code reopened after a reload keeps its bans; any other code starts clean.
  const banned = loadBannedPids(session, code);
  if (banned.length) mine.bans = makeBanList(banned);
  else clearBannedPids(session);
  host = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (host !== mine) return;
    if (detail.taken && resume) {
      // The old tab's registration may not have expired at the broker yet.
      if (Date.now() < resumeUntil) {
        setNetStatus("Waiting for your old code to free up.");
        setTimeout(() => {
          if (host === mine && role === "host") startHosting(plan, { resume, plain });
        }, RESUME_RETRY_MS);
      } else if (plain) {
        // Could not get the old code back: carry on under a new one.
        restartWithFreshCode();
      } else {
        stopHosting();
        setNetStatus(detail.message, true);
        $("netRetryBtn").classList.add("hidden");
      }
      return;
    }
    if (detail.taken && matchInfo) {
      stopHosting();
      matchProblem(detail.message);
      return;
    }
    if (detail.taken && !retriedTaken) {
      // Another tab holds it, or the broker has not let go of it yet.
      retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting") retriedTaken = false;
    onHostStatus(detail);
  });
  mine.addEventListener("message", ({ detail }) => {
    if (host === mine) onHostMessage(detail.message, detail.from);
  });
  mine.addEventListener("leave", () => {
    if (host === mine) {
      game.refresh();
      renderBar();
    }
  });

  try {
    await mine.start(code);
  } catch {
    if (host !== mine) return;
    host = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
  }
}

function onHostStatus({ status, message }) {
  if (status === "error") {
    // With a game under way the board stays; the bar says what happened.
    if (game.current()?.mode === "network") renderBar(message);
    else if (matchInfo) {
      stopHosting();
      matchProblem(message);
    } else setNetStatus(message, true);
    return;
  }
  if (status === "waiting" && !game.current()) {
    setNetStatus(matchInfo ? "Waiting for your opponent to connect." : "Waiting for the other device to join.");
  }
  if (status === "connected") {
    clearTimeout(matchTimer);
    acquireWakeLock();
  }
  renderBar();
  game.refresh();
}

function restartWithFreshCode() {
  store.remove(HOST_CODE_KEY);
  startHosting(plan);
}

function savedSeat(c) {
  try {
    const r = JSON.parse(session.get(SEAT_KEY) ?? "null");
    if (r && r.code === c && typeof r.pid === "string" && Date.now() - r.at < SEAT_TTL_MS) return validPlayerId(r.pid);
  } catch {
    // Damaged: no seat held.
  }
  session.remove(SEAT_KEY);
  return null;
}

function saveSeat(h) {
  if (h.seatPid) session.set(SEAT_KEY, JSON.stringify({ code, pid: h.seatPid, at: Date.now() }));
}

function stopHosting() {
  session.remove(SEAT_KEY);
  forgetMatch(session);
  clearBannedPids(session);
  clearTimeout(matchTimer);
  host?.close();
  host = null;
  role = null;
  releaseWakeLock();
}

// The game starts once the guest has said hello, so the server's clock
// starts from when both are there.
async function startNetworkGame() {
  if (startingGame) return;
  startingGame = true;
  try {
    const g = await game.launch({
      mode: "network",
      role: "host",
      seed: plan.seed,
      size: plan.size,
      sideChoice: plan.side,
    });
    if (g) g.netGame = ++netGame;
    // From the first game on, the seat belongs to this guest, link or not.
    if (host && !host.holdSeat) {
      host.holdSeat = true;
      saveSeat(host);
    }
  } finally {
    startingGame = false;
  }
  broadcast();
}

function broadcast() {
  const g = game.current();
  if (role !== "host" || !host || !g || g.mode !== "network" || !g.netGame) return;
  host.send(game.snapshot());
}

function onHostMessage(message, from) {
  lastHeard = Date.now();
  const g = game.current();
  const guestSide = g && g.mode === "network" ? g.firstSide ^ 1 : 1;
  const live = g && g.mode === "network" && !game.isOver();
  const ply = Number.isInteger(message.ply) ? message.ply : -1;

  switch (message.type) {
    case "hello":
      if (message.v !== PROTOCOL_VERSION) {
        host.send({ type: "old", v: PROTOCOL_VERSION }, from);
        return;
      }
      if (!g || g.mode !== "network") startNetworkGame();
      else if (g.netGame) host.send(game.snapshot(), from);
      renderBar();
      return;
    case "move":
      if (!live || !isCell(message.cell)) break;
      if (ply !== g.moves.length || game.state().rec.turn !== guestSide) break;
      if (g.takeback) game.setTakeback(null);
      game.playMove(message.cell, { from: "network" });
      return;
    case "resign":
      if (live && ply === g.moves.length) game.resign(guestSide);
      break;
    case "takeback":
      if (g && !g.takeback && ply === g.moves.length && game.undoPlies(guestSide) > 0) game.setTakeback({ by: guestSide });
      break;
    case "takeback-cancel":
      if (g?.takeback?.by === guestSide) game.setTakeback(null);
      break;
    case "takeback-answer":
      if (g?.takeback?.by === (guestSide ^ 1)) {
        if (message.yes === true) game.takeBack(game.undoPlies(guestSide ^ 1), guestSide ^ 1);
        else game.setTakeback(null);
      }
      break;
    case "chat":
      hostChat("guest", message.text, from);
      return;
    case "bye":
      guestGone("Your opponent left. Share the new code to play again.");
      return;
    default:
      // ping, and anything this build does not know: ignored, never thrown on.
      return;
  }
  broadcast();
}

// The guest left or was removed: this code is spent, and the game with it.
function guestGone(text) {
  if (matchInfo || borrowedCode) {
    // An online match's code is spent; the player's own code is not.
    matchInfo = null;
    game.endGame();
    stopHosting();
    return;
  }
  store.remove(HOST_CODE_KEY);
  game.endGame();
  startHosting({ ...plan, seed: null });
  setNetStatus(text);
}

/* ---- chat ---- */

const SEAT_FALLBACK = { host: "Host", guest: "Guest" };

// Names come from this device's own player list, never from a message.
function seatName(seat) {
  if (matchInfo) {
    const p = matchInfo.players[seat === "host" ? 0 : 1];
    if (p?.name) return p.name;
  } else if (seat === "host" && role === "host") {
    const own = getSettings().name;
    if (own) return own;
  }
  return SEAT_FALLBACK[seat];
}

// Host only. `from` is the sender's peer id for the rate limit; the host's
// own messages come through here too, as seat "host".
function hostChat(seat, text, from = "host") {
  if (role !== "host" || !host) return;
  const verdict = relay.handle(from, text);
  if (verdict.action === "drop") return;
  if (verdict.action === "slow") {
    if (seat === "host") chatNotice("Slow down a little.");
    else host.send({ type: "chatSlow" }, from);
    return;
  }
  const out = { from: seat, name: seatName(seat), text: verdict.text };
  host.send({ type: "chat", ...out });
  receiveChat(out, seat === "host");
}

function sendChat(text) {
  if (role === "host") hostChat("host", text);
  else if (role === "guest") guest?.send({ type: "chat", text });
}

function kickGuest(id) {
  if (role !== "host" || !host?.links.has(id)) return;
  relay.forget(id);
  host.kick(id);
  saveBannedPids(session, code, host.bans.pids());
  guestGone("You removed your opponent. Share the new code to play again.");
}

function syncChatState() {
  let on = false;
  let list = [];
  if (role === "host") {
    on = Boolean(host?.links.size);
    list = [{ id: "host", name: seatName("host"), self: true }];
    for (const id of host?.links.keys() ?? []) list.push({ id: "guest", name: seatName("guest"), kickId: id });
  } else if (role === "guest") {
    on = guest?.status === "connected";
    list = [
      { id: "host", name: seatName("host") },
      { id: "guest", name: "You", self: true },
    ];
  }
  syncChat({ key: role ? `${role}:${code}` : null, on, list, kickable: role === "host" });
}

/* ---- joining ---- */

const session = {
  get(key) {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      // Not remembered: the next reconnect tries direct first.
    }
  },
  remove(key) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Nothing to forget.
    }
  },
};

// `forceRelay` skips the direct attempt, for testing from the console.
export async function join(input, { forceRelay = false, match = null, resume = false } = {}) {
  const c = normaliseCode(input);
  if (!isValidCode(c)) {
    setNetStatus(`A code is ${CODE_LENGTH} characters.`, true);
    const field = $("joinInput");
    field.classList.remove("shake");
    void field.offsetWidth;
    field.classList.add("shake");
    field.focus();
    return;
  }
  if (role !== "guest" || code !== c) reconnects = 0;
  closeAll();
  forgetResumeUnless(c);
  if (resume) resumeJoin = { code: c, startedAt: Date.now() };
  else if (resumeJoin?.code !== c) resumeJoin = null;
  borrowedCode = false;
  // A retry of the same match keeps it; a typed code is never a match.
  retryIsSearch = false;
  matchInfo = match ?? (matchInfo?.role === "guest" && matchInfo.code === c ? matchInfo : null);
  role = "guest";
  code = c;
  lastState = 0;

  if (!game.current() || game.current().mode !== "network") {
    game.showPanel("net");
    $("hostView").classList.add("hidden");
    $("newCodeBtn").classList.add("hidden");
    renderMatchView();
  }
  $("netRetryBtn").classList.add("hidden");
  $("netNote").textContent = DEFAULT_NOTE;
  setNetStatus(
    navigator.onLine === false
      ? "Network games need a connection to pair."
      : matchInfo || resumeJoin
        ? "Connecting to your opponent."
        : `Connecting to ${c}.`
  );

  // Skip the direct attempt if this code needed the relay last time.
  const relayFirst = forceRelay || session.get(RELAY_KEY) === c;
  await attempt(relayFirst ? "relay" : "direct");
}

async function attempt(next) {
  const id = ++attemptId;
  mode = next;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  const old = guest;
  guest = null;
  old?.close();

  let iceServers; // undefined: STUN only
  if (mode === "relay") {
    fetchingRelay = true;
    if (game.current()?.mode !== "network") setNetStatus("Trying another route.");
    renderBar();
    const pending = prefetch;
    prefetch = null;
    iceServers = await (pending || getRelayIceServers());
    fetchingRelay = false;
    if (id !== attemptId || role !== "guest") return; // left, or superseded
    if (!iceServers) {
      // Relay unavailable: reported exactly as the STUN only build does.
      onGuestStatus({ status: "unreachable", relay: true });
      return;
    }
  }

  const mine = new Guest();
  guest = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (guest === mine) onGuestStatus({ ...detail, relay: mode === "relay" });
  });
  mine.addEventListener("message", ({ detail }) => {
    if (guest === mine) onGuestMessage(detail.message);
  });

  try {
    await mine.connect(code, undefined, {
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    store.set(LAST_CODE_KEY, code);
  } catch {
    if (guest !== mine) return;
    guest = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
    $("netRetryBtn").classList.remove("hidden");
  }
}

const UNREACHABLE =
  "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen.";

function onGuestStatus({ status, message, relay, type }) {
  const inGame = game.current()?.mode === "network";

  // The host of an online match may not have reached the broker yet.
  // The same goes for a guest rejoining after a reload: the host may be reloading too.
  const rejoin = matchInfo?.role === "guest" ? matchInfo : resumeJoin?.code === code ? resumeJoin : null;
  if (status === "error" && type === "peer-unavailable" && rejoin && !inGame) {
    if (Date.now() - rejoin.startedAt < MATCH_JOIN_WINDOW_MS) {
      setNetStatus("Waiting for the host to be ready.");
      clearTimeout(joinRetryTimer);
      joinRetryTimer = setTimeout(() => {
        if (role === "guest" && (matchInfo === rejoin || resumeJoin === rejoin)) join(rejoin.code);
      }, MATCH_JOIN_RETRY_MS);
      return;
    }
  }

  // Rejoining a host that went away: an unavailable code just means it has
  // not registered again yet, so every failure is another try, not an error.
  if (hostGone && (status === "error" || status === "dropped" || (status === "unreachable" && mode === "relay"))) {
    scheduleRejoin();
    renderBar();
    return;
  }

  if (status === "connecting" && mode === "direct") {
    // Warm the relay credentials while a slow direct attempt is still running.
    clearTimeout(prefetchTimer);
    const mine = guest;
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest === mine && mine?.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  } else if (status !== "connecting") {
    clearTimeout(prefetchTimer);
  }

  // The direct path failed: one retry through the relay, never more. The
  // user sees "connecting" throughout, never this unreachable.
  if (status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  if (status === "connecting" && relay && !inGame) {
    setNetStatus("Trying another route.");
  } else if (status === "connected") {
    reconnects = 0;
    connectedAt = Date.now();
    clearHostGone();
    if (relay) session.set(RELAY_KEY, code);
    else session.remove(RELAY_KEY);
    prefetch = null;
    acquireWakeLock();
    if (!inGame) setNetStatus("Connected. Waiting for the host's game.");
    // A relay attempt keeps the STUN entries, so a direct pair can still win.
    const mine = guest;
    if (relay) {
      isRelayed(mine?.link).then((yes) => {
        if (guest !== mine || mine.status !== "connected") return;
        viaRelay = yes;
        if (!game.current() || game.current().mode !== "network") {
          setNetStatus(yes ? "Connected via relay. Waiting for the host's game." : "Connected. Waiting for the host's game.");
        }
        renderBar();
      });
    }
  } else if (status === "dropped") {
    if (inGame) {
      startHostGone();
    } else if (reconnects < 3) {
      // Probably coming back: try again quietly a few times.
      reconnects++;
      setTimeout(() => role === "guest" && guest?.status === "dropped" && join(code), 1500);
    } else if (!inGame) {
      setNetStatus("The connection dropped.", true);
      $("netRetryBtn").classList.remove("hidden");
    }
  } else if (status === "unreachable" || status === "error") {
    const text = status === "unreachable" ? UNREACHABLE : message;
    if (resumeJoin && !inGame) {
      // The rejoin did not work: the normal error, and nothing to resume next time.
      forgetMatch(session);
      resumeJoin = null;
    }
    if (inGame) {
      renderBar(text);
    } else {
      setNetStatus(text, true);
      $("netRetryBtn").classList.remove("hidden");
    }
  }
  renderBar();
  game.refresh();
}

function validSnapshot(s) {
  return (
    s.type === "state" &&
    Number.isInteger(s.game) &&
    typeof s.seed === "string" &&
    s.seed.length <= 20 &&
    (s.firstSide === 0 || s.firstSide === 1) &&
    Array.isArray(s.moves) &&
    s.moves.length <= MAX_PLIES &&
    s.moves.every(isCell) &&
    validEnd(s.end) &&
    typeof s.serverSeed === "boolean" &&
    Array.isArray(s.undos) &&
    s.undos.length === 2 &&
    s.undos.every((n) => Number.isInteger(n) && n >= 0 && n < 100000) &&
    (s.takeback === null || (typeof s.takeback === "object" && (s.takeback.by === 0 || s.takeback.by === 1))) &&
    (s.gameId === null || (typeof s.gameId === "string" && UUID.test(s.gameId)))
  );
}

function onGuestMessage(message) {
  switch (message.type) {
    case "state":
      if (!validSnapshot(message)) return;
      lastState = Date.now();
      // Rebuilt field by field, so nothing unexpected rides along.
      game.loadSnapshot({
        game: message.game,
        seed: message.seed,
        firstSide: message.firstSide,
        gameId: message.gameId,
        serverSeed: message.serverSeed,
        moves: message.moves.slice(),
        end: message.end && { by: "resign", side: message.end.side },
        undos: message.undos.slice(),
        takeback: message.takeback && { by: message.takeback.by },
      });
      renderBar();
      return;
    case "chat":
      if (message.from === "host" || message.from === "guest") {
        receiveChat(message, message.from === "guest");
      }
      return;
    case "chatSlow":
      chatNotice("Slow down a little.");
      return;
    case "kicked":
      matchInfo = null;
      leaveGuest();
      game.endGame();
      $("seedNote").textContent = "The host removed you from the game.";
      return;
    case "full":
      // Someone else holds the seat: stop trying, never fight for it.
      endGuestSession("This game is full.");
      return;
    case "bye":
      endGuestSession("Host left the game.");
      return;
    case "host-reload":
      startHostGone();
      return;
    case "old":
      setNetStatus("The host's device is on a different version. Reload both and try again.", true);
      return;
    default:
      return;
  }
}

// The guest's session is over for a reason it was told: back to the menu.
function endGuestSession(text) {
  const wasMatch = Boolean(matchInfo) && Boolean(matchNext);
  const inGame = game.current()?.mode === "network";
  matchInfo = null;
  leaveGuest();
  if (inGame) game.endGame();
  game.showPanel("net");
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  renderMatchView();
  if (wasMatch) {
    matchProblem(text);
  } else {
    setNetStatus(text, true);
    $("netRetryBtn").classList.remove("hidden");
  }
}

// The host went away mid-game: hang up and keep asking for the same code.
function startHostGone() {
  if (role !== "guest" || hostGone || game.current()?.mode !== "network") return;
  hostGone = { since: Date.now(), tries: 0, timer: null };
  guest?.close();
  scheduleRejoin();
  renderBar();
}

function scheduleRejoin() {
  if (!hostGone) return;
  if (Date.now() - hostGone.since > REJOIN_GIVE_UP_MS) {
    clearHostGone();
    closeAll();
    game.endGame();
    game.showPanel("net");
    $("hostView").classList.add("hidden");
    $("newCodeBtn").classList.add("hidden");
    renderMatchView();
    setNetStatus("Host disconnected. Could not reconnect.", true);
    $("netRetryBtn").classList.remove("hidden");
    return;
  }
  const delay = REJOIN_DELAYS_MS[Math.min(hostGone.tries++, REJOIN_DELAYS_MS.length - 1)];
  clearTimeout(hostGone.timer);
  hostGone.timer = setTimeout(() => {
    if (hostGone && role === "guest") join(code);
  }, delay);
}

function clearHostGone() {
  clearTimeout(hostGone?.timer);
  hostGone = null;
}

function leaveGuest() {
  clearHostGone();
  forgetMatch(session);
  resumeJoin = null;
  clearTimeout(joinRetryTimer);
  attemptId++;
  clearTimeout(prefetchTimer);
  prefetch = null;
  fetchingRelay = false;
  guest?.leave();
  guest = null;
  role = null;
  store.remove(LAST_CODE_KEY);
  session.remove(RELAY_KEY);
  releaseWakeLock();
}

/* ---- online matches ---- */

// The options this device would host with, as a few short display strings.
function matchSettings(next) {
  return { board: `${next.size}×${next.size}`, hostPlays: next.side ? next.side.toUpperCase() : "Either" };
}

function findMatch(next) {
  forgetMatch(session);
  resumeJoin = null;
  closeAll();
  role = null;
  matchInfo = null;
  retryIsSearch = false;
  matchNext = { ...next };
  clearTimeout(matchTimer);
  const mine = new MatchSearch({
    clientKey: clientKey(),
    size: MATCH_SIZE,
    code: generateCode(),
    name: getSettings().name ?? "",
    settings: matchSettings(next),
  });
  search = mine;
  const began = Date.now();

  game.showPanel("net");
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
  $("netNote").classList.add("hidden");
  $("matchView").classList.add("hidden");
  $("netRetryLabel").textContent = "Try again";
  let others = 0;
  const show = () => {
    if (search !== mine) return;
    const wait = formatWait(Date.now() - began);
    const more = others > 0 ? ` ${others} other${others === 1 ? " is" : "s are"} searching.` : "";
    setNetStatus(`Searching for players… ${wait}.${more}`);
  };
  mine.addEventListener("status", ({ detail }) => {
    others = detail.searching ?? 0;
    show();
  });
  mine.addEventListener("matched", ({ detail }) => {
    if (search !== mine) return;
    stopSearch();
    onMatched(detail);
  });
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    stopSearch();
    matchProblem(detail.message);
  });
  searchClock = setInterval(show, 1000);
  show();
  mine.start();
}

function stopSearch() {
  clearInterval(searchClock);
  searchClock = null;
  // A search still queued leaves the queue; one that matched has nothing to cancel.
  search?.cancel();
  search = null;
  $("netNote")?.classList.remove("hidden");
}

function onMatched(detail) {
  const settings = detail.settings ?? {};
  const players = [...detail.players].sort((a, b) => Number(b.host) - Number(a.host));
  if (!isValidCode(detail.code)) {
    matchProblem("The match could not be set up.");
    return;
  }
  const m = { code: detail.code, role: detail.role, players, settings, startedAt: Date.now() };
  // A reload reopens it as a party; see match-resume.js.
  rememberMatch(session, {
    role: detail.role,
    code: detail.code,
    size: MATCH_SIZE,
    players,
    settings: detail.role === "host" ? matchSettings(matchNext) : settings,
    plan: { size: matchNext.size, side: matchNext.side ?? null },
  });
  if (detail.role === "host") {
    m.settings = matchSettings(matchNext);
    startHosting(matchNext, { match: m });
  } else {
    join(detail.code, { match: m });
  }
}

function renderMatchView() {
  const view = $("matchView");
  if (!matchInfo) {
    view.classList.add("hidden");
    $("netNote").classList.remove("hidden");
    return;
  }
  const list = $("matchPlayers");
  list.replaceChildren();
  for (const p of matchInfo.players) {
    const li = document.createElement("li");
    li.textContent = p.name || "Player";
    if (p.host) {
      const tag = document.createElement("span");
      tag.className = "match-host";
      tag.textContent = " (host)";
      li.append(tag);
    }
    list.append(li);
  }
  const options = Object.entries(matchInfo.settings)
    .map(([k, v]) => `${OPTION_LABELS[k] ?? k}: ${v}`)
    .join(", ");
  $("matchOptions").textContent = options ? `Host's options. ${options}` : "";
  $("netNote").classList.add("hidden");
  view.classList.remove("hidden");
}

// A match that did not come off: say why, and offer another search.
function matchProblem(text) {
  forgetMatch(session);
  retryIsSearch = true;
  setNetStatus(text, true);
  $("netRetryLabel").textContent = "Search again";
  $("netRetryBtn").classList.remove("hidden");
}

/* ---- both ---- */

// A code other than the remembered match's means a different game: forget the match.
function forgetResumeUnless(c) {
  const saved = recallMatch(session);
  if (saved && saved.code !== c) forgetMatch(session);
}

// Page load: an online match from before a reload comes back as a party.
// So a reload hosts this code again, as an ordinary party.
function keepPartyForReload() {
  if (!Number.isInteger(plan?.size)) return;
  const m = recallMatch(session);
  rememberMatch(session, {
    role: "host",
    code,
    size: MATCH_SIZE,
    players: m?.players ?? [],
    settings: m?.settings ?? {},
    plan: { size: plan.size, side: plan.side ?? null },
  });
}

function resumeOnlineMatch() {
  const saved = recallMatch(session);
  if (!saved || game.current()) return;
  resumeUntil = Date.now() + RESUME_WINDOW_MS;
  if (saved.role === "host") startHosting(saved.plan, { resume: saved.code, plain: saved.players.length === 0 });
  else join(saved.code, { resume: true });
}

function closeAll() {
  clearTimeout(joinRetryTimer);
  clearTimeout(matchTimer);
  stopSearch();
  // A relay fetch still in flight belongs to the attempt being closed.
  attemptId++;
  clearTimeout(prefetchTimer);
  fetchingRelay = false;
  host?.close();
  host = null;
  guest?.close();
  guest = null;
}

function setNetStatus(text, error = false) {
  $("netRetryLabel").textContent = matchInfo || retryIsSearch ? "Search again" : "Try again";
  const el = $("netStatus");
  el.textContent = text;
  el.classList.toggle("error", error);
}

// The line under the board in a network game.
function renderBar(problem) {
  const g = game.current();
  const bar = $("netBar");
  if (!g || g.mode !== "network") {
    bar.classList.add("hidden");
    return;
  }
  let tone = "busy";
  let text;
  if (role === "host") {
    if (host?.links.size) {
      tone = "ok";
      text = matchInfo ? "Online match. Connected" : "Connected";
    } else {
      tone = "warn";
      text = `Opponent disconnected. They can rejoin with ${code}.`;
    }
  } else if (role === "guest") {
    const fresh = Date.now() - lastState < GUEST_STALE_MS;
    if (hostGone) {
      tone = "warn";
      text = "Host disconnected. Reconnecting.";
    } else if (guest?.status === "connected" && fresh) {
      tone = "ok";
      text = viaRelay ? "Connected to the host via relay" : "Connected to the host";
    } else if (guest?.status === "connected") {
      tone = "warn";
      text = "The connection looks stale.";
    } else if (fetchingRelay || (guest?.status === "connecting" && mode === "relay")) {
      text = "Reconnecting. Trying another route.";
    } else if (guest?.status === "connecting" || guest?.status === "dropped") {
      text = "Reconnecting.";
    } else {
      tone = "error";
      text = "Disconnected.";
    }
  } else {
    tone = "error";
    text = "Not connected.";
  }
  if (matchInfo && tone === "ok" && role === "guest") text = `Online match. ${text}`;
  if (problem) {
    tone = "error";
    text = problem;
  }
  bar.dataset.tone = tone;
  $("netBarText").textContent = text;
  bar.classList.remove("hidden");
}

async function acquireWakeLock() {
  try {
    if (!wakeLock && "wakeLock" in navigator && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    }
  } catch {
    // Refused or unsupported: the screen may sleep, nothing else changes.
  }
}

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function tick() {
  if (role === "host" && host) {
    // A guest silent this long has probably gone; its seat reopens.
    if (host.links.size && Date.now() - lastHeard > HOST_SILENCE_MS) {
      host.dropAll();
      game.refresh();
    }
  }
  if (role === "guest") {
    // A link can look open with nobody on the other end.
    const since = lastState || connectedAt;
    if (!hostGone && guest?.status === "connected" && since && Date.now() - since > HOST_GONE_MS) startHostGone();
    renderBar();
  }
  syncChatState();
}

export function initMultiplayer({ joinCode } = {}) {
  game.setNet(adapter);
  initChat({ send: sendChat, kick: kickGuest });

  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("joinInput").value);
  });
  $("joinInput").addEventListener("input", (e) => {
    const c = normaliseCode(e.target.value);
    if (c !== e.target.value) e.target.value = c;
  });
  $("copyLinkBtn").addEventListener("click", async () => {
    $("copyLinkLabel").textContent = (await copyText(joinLink(code))) ? "Copied" : "Copy failed";
  });
  $("newCodeBtn").addEventListener("click", () => {
    if (role === "host") restartWithFreshCode();
  });
  $("netRetryBtn").addEventListener("click", () => {
    if ((matchInfo || retryIsSearch) && matchNext) findMatch(matchNext);
    else if (role === "guest" || code) join(code);
  });
  $("netCancelBtn").addEventListener("click", () => {
    stopSearch();
    if (role === "host") stopHosting();
    else leaveGuest();
    matchInfo = null;
    retryIsSearch = false;
    game.endGame();
  });

  // The steady beat, which doubles as the host's heartbeat.
  setInterval(() => role === "host" && broadcast(), SNAPSHOT_MS);
  setInterval(tick, TICK_MS);
  setInterval(() => role === "guest" && guest?.send({ type: "ping" }), PING_MS);

  // The page is going: guests keep the code and rejoin when it reopens.
  window.addEventListener("pagehide", () => {
    if (role !== "host" || !host) return;
    if (game.current()?.mode === "network" || host.links.size) keepPartyForReload();
    host.send({ type: "host-reload" });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role && adapter.connected()) acquireWakeLock();
    // Back from the background with a channel that died meanwhile.
    if (role === "guest" && guest?.status === "dropped") join(code);
  });

  // From a join link, or from last time.
  const initial = normaliseCode(joinCode) || readStored(LAST_CODE_KEY) || "";
  if (initial) $("joinInput").value = initial;
  hydrateIcons($("net"));

  // A join link or a shared replay is what this tab was opened for.
  const opened = normaliseCode(joinCode) || new URLSearchParams(location.search).has("watch");
  if (opened) forgetMatch(session);
  else resumeOnlineMatch();
}
