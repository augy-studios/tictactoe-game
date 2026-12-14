// An online match survives a reload "as a party": the tab remembers the match
// in sessionStorage (this tab only, gone when it closes), and after a reload
// the host reopens the same code while the guest rejoins it. No matchmaking
// search is ever started from here. `storage` has get, set and remove, as
// multiplayer.js's session helper does; nothing here touches the DOM.

import { isValidCode, normaliseCode } from "./net.js";

export const RESUME_KEY = "oxogame.onlineMatch";
export const RESUME_MAX_AGE_MS = 15 * 60 * 1000;

const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

export function rememberMatch(storage, match, now = Date.now()) {
  storage.set(RESUME_KEY, JSON.stringify({ ...match, at: now }));
}

export function forgetMatch(storage) {
  storage.remove(RESUME_KEY);
}

// The remembered match, rebuilt field by field, or null when there is none,
// it is older than 15 minutes, or it is not what this build wrote.
export function recallMatch(storage, now = Date.now()) {
  const raw = storage.get(RESUME_KEY);
  if (!raw) return null;
  let saved = null;
  try {
    saved = JSON.parse(raw);
  } catch {
    // Dropped below.
  }
  const code = normaliseCode(saved?.code);
  const fresh = Number.isFinite(saved?.at) && now - saved.at >= 0 && now - saved.at <= RESUME_MAX_AGE_MS;
  const roleOk = saved?.role === "host" || saved?.role === "guest";
  const size = saved?.plan?.size;
  if (!saved || !fresh || !roleOk || !isValidCode(code) || !Number.isInteger(size) || size < 3 || size > 5) {
    forgetMatch(storage);
    return null;
  }
  const side = saved.plan.side === "x" || saved.plan.side === "o" ? saved.plan.side : null;
  const players = Array.isArray(saved.players)
    ? saved.players.slice(0, 2).map((p) => ({ name: text(p?.name, 30), host: p?.host === true }))
    : [];
  const settings = {};
  for (const [k, v] of Object.entries(saved.settings && typeof saved.settings === "object" ? saved.settings : {}).slice(0, 8)) {
    if (typeof v === "string") settings[text(k, 20)] = text(v, 40);
  }
  return { role: saved.role, code, plan: { seed: null, size, side }, players, settings, at: saved.at };
}
