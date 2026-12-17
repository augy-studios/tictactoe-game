#!/usr/bin/env node
// Who gets the single guest seat (decideSeat in main-site/js/net.js).
//
// Run: node scripts/test-seat.mjs

import { decideSeat } from "../main-site/js/net.js";

let failed = 0;
const check = (name, ok) => {
  if (!ok) {
    failed++;
    console.error(`  FAIL ${name}`);
  }
};

const A = "aaaaaaaa-1111";
const B = "bbbbbbbb-2222";

check("empty seat, nobody before a game: first come", decideSeat({ pid: A }) === "seat");
check("pid-less newcomer takes an empty seat", decideSeat({ pid: null }) === "seat");
check("seated guest reconnects: replaces", decideSeat({ seatPid: A, held: true, occupied: true, pid: A }) === "replace");
check("seated guest back after the link dropped: replaces", decideSeat({ seatPid: A, held: true, occupied: false, pid: A }) === "replace");
check("third device while seat is live: full", decideSeat({ seatPid: A, held: true, occupied: true, pid: B }) === "full");
check("third device while guest link is down: full", decideSeat({ seatPid: A, held: true, occupied: false, pid: B }) === "full");
check("third device before a game, guest connected: full", decideSeat({ seatPid: A, held: false, occupied: true, pid: B }) === "full");
check("before a game with nobody connected: first come", decideSeat({ seatPid: A, held: false, occupied: false, pid: B }) === "seat");
check("old build (no pid) while seat held: full", decideSeat({ seatPid: A, held: true, occupied: true, pid: null }) === "full");
check("old build while seated guest has no pid: full", decideSeat({ seatPid: null, held: true, occupied: true, pid: null }) === "full");
check("held seat of an unknown guest, link down: free", decideSeat({ seatPid: null, held: true, occupied: false, pid: A }) === "seat");

if (failed) {
  console.error(`${failed} failed`);
  process.exit(1);
}
console.log("seat decisions ok");
