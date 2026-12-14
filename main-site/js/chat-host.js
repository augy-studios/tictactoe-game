// The host's side of live chat, with no DOM and no network so node can test
// it. A guest sends raw text; only the host cleans, rate limits and relays it,
// so a modified guest cannot skip the filter for anybody else.

import { cleanChat, makeRateLimit } from "./chat-core.js";
import { validPlayerId } from "./player-id.js";

// handle() says what to do with one message from `senderId`:
//   { action: "drop" }              not a string, or nothing left after cleaning
//   { action: "slow" }              over the limit: tell only the sender
//   { action: "relay", text }       send this cleaned text to everybody
export function makeRelay() {
  const limit = makeRateLimit();
  return {
    handle(senderId, raw, now = Date.now()) {
      if (typeof raw !== "string") return { action: "drop" };
      const text = cleanChat(raw);
      if (text === null) return { action: "drop" };
      if (!limit.allow(senderId, now)) return { action: "slow" };
      return { action: "relay", text };
    },
    forget: (id) => limit.forget(id),
  };
}

// Peer ids and hidden player ids the host has removed. They are refused for
// the rest of the session. A reload gives a guest a new peer id, so the player
// id is what keeps them out.
export const BANNED_PIDS_KEY = "oxogame.bannedPids";
const PID_CAP = 50;

export function makeBanList(pids = []) {
  const ids = new Set();
  const players = new Set();
  const addPid = (pid) => {
    const ok = validPlayerId(pid);
    if (!ok) return;
    players.delete(ok);
    players.add(ok);
    while (players.size > PID_CAP) players.delete(players.values().next().value);
  };
  for (const pid of pids) addPid(pid);
  return {
    // `pid` may be missing (old or modified guest); only a valid one is kept.
    ban(id, pid) {
      if (id) ids.add(id);
      addPid(pid);
    },
    has: (id) => ids.has(id),
    hasPid: (pid) => Boolean(validPlayerId(pid)) && players.has(pid),
    // Refused if either the peer id or the player id is banned.
    refuses: (id, pid) => ids.has(id) || (Boolean(validPlayerId(pid)) && players.has(pid)),
    pids: () => [...players],
  };
}

// The banned player ids for the code being hosted, in sessionStorage (this tab
// only). A host that reloads and reopens the same code gets them back; any
// other code starts clean. `storage` has get, set and remove.
export function saveBannedPids(storage, code, pids) {
  storage.set(BANNED_PIDS_KEY, JSON.stringify(pids.slice(-PID_CAP)));
  storage.set(BANNED_PIDS_KEY + "Code", String(code));
}

export function loadBannedPids(storage, code) {
  if (storage.get(BANNED_PIDS_KEY + "Code") !== String(code)) return [];
  try {
    const list = JSON.parse(storage.get(BANNED_PIDS_KEY));
    return Array.isArray(list) ? list.filter((p) => validPlayerId(p)).slice(-PID_CAP) : [];
  } catch {
    return [];
  }
}

export function clearBannedPids(storage) {
  storage.remove(BANNED_PIDS_KEY);
  storage.remove(BANNED_PIDS_KEY + "Code");
}
