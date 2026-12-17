#!/usr/bin/env node
// What a tab remembers of an online match across a reload.
// Run: node scripts/test-resume.mjs

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const js = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site", "js");
const { rememberMatch, recallMatch, forgetMatch, RESUME_KEY, RESUME_MAX_AGE_MS } = await import(join(js, "match-resume.js"));

const map = new Map();
const storage = {
  get: (k) => map.get(k) ?? null,
  set: (k, v) => map.set(k, v),
  remove: (k) => map.delete(k),
};
const match = {
  role: "host",
  code: "BCDFGH",
  size: 2,
  players: [{ name: "Ann", host: true }, { name: "Bob", host: false }],
  settings: { board: "3×3", hostPlays: "Either" },
  plan: { size: 3, side: null },
};

assert.equal(recallMatch(storage, 1000), null);
rememberMatch(storage, match, 1000);
const back = recallMatch(storage, 1000 + 60000);
assert.equal(back.role, "host");
assert.equal(back.code, "BCDFGH");
assert.deepEqual(back.plan, { seed: null, size: 3, side: null });
assert.equal(back.players[1].name, "Bob");
assert.deepEqual(back.settings, match.settings);

// Older than 15 minutes: gone, and removed.
assert.equal(recallMatch(storage, 1000 + RESUME_MAX_AGE_MS + 1), null);
assert.equal(map.has(RESUME_KEY), false);

// Not something this build wrote.
for (const bad of ["{", "null", JSON.stringify({ ...match, role: "spectator", at: 1 }), JSON.stringify({ ...match, code: "AEIOU1", at: 1 }), JSON.stringify({ ...match, plan: { size: 9 }, at: 1 }), JSON.stringify({ ...match, at: 5000 })]) {
  map.set(RESUME_KEY, bad);
  assert.equal(recallMatch(storage, 1000), null, bad);
  assert.equal(map.has(RESUME_KEY), false);
}

rememberMatch(storage, { ...match, role: "guest", plan: { size: 4, side: "o" } }, 1000);
assert.equal(recallMatch(storage, 2000).plan.side, "o");
forgetMatch(storage);
assert.equal(recallMatch(storage, 2000), null);

// An ordinary hosted game: no players, still reopens.
rememberMatch(storage, { role: "host", code: "BCDFGH", size: 2, players: [], settings: {}, plan: { size: 3, side: "x" } }, 1000);
const party = recallMatch(storage, 2000);
assert.equal(party.players.length, 0);
assert.equal(party.plan.side, "x");
assert.equal(recallMatch(storage, 1000 + RESUME_MAX_AGE_MS + 1), null);

console.log("test-resume: ok");
