#!/usr/bin/env node
// api/match.js input checks, with fetch stubbed so no database is touched.
// Run: node scripts/test-match.mjs

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

process.env.SUPABASE_URL = "http://stub.invalid";
process.env.SUPABASE_SERVICE_KEY = "stub";

const calls = [];
globalThis.fetch = async (url, init) => {
  const name = String(url).split("/rpc/")[1];
  calls.push({ name, body: JSON.parse(init.body) });
  const reply = name === "oxogame_match_skill" ? 0.75 : { status: "waiting", ticket: "t" };
  return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
};

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site", "api");
const handler = (await import(join(root, "match.js"))).default;

async function post(body) {
  let status = 200;
  let json;
  const res = {
    headersSent: false,
    setHeader() {},
    status(s) { status = s; return this; },
    json(j) { json = j; this.headersSent = true; },
  };
  await handler({ method: "POST", body, headers: {} }, res);
  return { status, json };
}

const base = { action: "poll", client_key: "abcdefghijklmnop", size: 2, code: "bcdfgh" };

let r = await post(base);
assert.equal(r.status, 200);
const poll = calls.find((c) => c.name === "uwugames_match_poll");
assert.equal(poll.body.p_app, "tictactoe");
assert.equal(poll.body.p_code, "BCDFGH");
assert.equal(poll.body.p_skill, 0.75);

assert.equal((await post({ ...base, size: 3 })).json.error, "bad_size");
assert.equal((await post({ ...base, size: 1 })).json.error, "bad_size");
assert.equal((await post({ ...base, code: "x" })).json.error, "bad_code");
assert.equal((await post({ ...base, client_key: "short" })).json.error, "bad_client_key");
assert.equal((await post({ ...base, ticket: "nope" })).json.error, "bad_ticket");
assert.equal((await post({ ...base, action: "x" })).json.error, "bad_action");

calls.length = 0;
await post({ ...base, name: "  <b>Ann</b>\n", settings: { board: "3x3", "bad key": 1, n: 2, o: { x: 1 } } });
const p = calls.find((c) => c.name === "uwugames_match_poll").body;
assert.equal(p.p_name, "bAnn/b");
assert.deepEqual(p.p_settings, { board: "3x3", n: 2 });

// A ticket in hand: skill is not looked up again.
calls.length = 0;
await post({ ...base, ticket: "0b1c2d3e-0000-4000-8000-000000000000" });
assert.ok(!calls.some((c) => c.name === "oxogame_match_skill"));

console.log("test-match: ok");
