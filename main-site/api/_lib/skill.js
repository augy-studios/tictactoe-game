// A player's skill for online matches: a percentile in [0, 1], 1 the best,
// or null when unrated. Worked out in the database from the leaderboard
// games this client_key started (oxogame_match_skill, migration 003), never
// from anything the browser sends. If the function is not there yet or the
// call fails, the player is simply unrated.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("oxogame_match_skill", { p_client_key: clientKey });
    const n = typeof value === "number" ? value : Number(value);
    return value === null || value === undefined || !Number.isFinite(n) ? null : Math.min(1, Math.max(0, n));
  } catch {
    return null;
  }
}
