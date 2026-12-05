"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const W = path.resolve(__dirname, "../../backend/_worker.js");
const BLOCK = path.join(__dirname, "reels-bulk-secure.txt");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}
function lineStart(s, idx) { return s.lastIndexOf("\n", idx) + 1; }

const orig = fs.readFileSync(W, "utf8");
const block = fs.readFileSync(BLOCK, "utf8").replace(/\s+$/, "") + "\n\n";

const START = "// 39. POST /api/reels/bulk";
const END = "// 40. POST /api/post-stats/bulk";

requireUnique(orig, "bulk start", START);
requireUnique(orig, "post-stats start", END);

const s = lineStart(orig, orig.indexOf(START));
const e = lineStart(orig, orig.indexOf(END));
if (!(s < e)) stop("anchors out of order. Nothing written.");

const old = orig.slice(s, e);
if (old.length > 2000) stop("old bulk route is " + old.length + " chars, expected under 2000.");
for (const m of [
  'path === "/api/reels/bulk"',
  "id::text = ANY",
  "err.message",
]) {
  if (!old.includes(m)) stop("old bulk route lacks expected text: " + m);
}

const out = orig.slice(0, s) + block + orig.slice(e);

if (count(out, 'path === "/api/reels/bulk"') !== 1) stop("expected exactly one /api/reels/bulk route.");
const ns = out.indexOf('path === "/api/reels/bulk"');
const ne = out.indexOf(END, ns);
const region = out.slice(ns, ne);

for (const m of [
  "getSessionUser(request, env, url)",
  "unnest($1::bigint[]) WITH ORDINALITY",
  "JOIN reels r ON r.id = req.id",
  "FROM blocks b",
  "FROM user_mutes um",
  "FROM reel_hides rh",
  "us.who_can_see_reels",
  "ORDER BY req.ord ASC",
  "REELS_BULK_FAILED",
]) {
  if (!region.includes(m)) stop("new bulk route lacks: " + m);
}

if (region.includes("id::text = ANY")) stop("old text-cast lookup still present.");
if (region.includes("error: err.message") || region.includes("error: String(err")) stop("raw DB error still returned to client.");

console.log("Old route: " + old.length + " chars");
console.log("New route: " + block.length + " chars");
console.log("Changes:");
console.log("  - indexed bigint lookup through unnest($1::bigint[])");
console.log("  - preserves requested order for Preview saved reels");
console.log("  - enforces blocks, user_mutes, reel_hides");
console.log("  - enforces audience + who_can_see_reels");
console.log("  - owner can always see own reels");
console.log("  - generic client error, server logs details");
console.log("Delta: " + (out.length - orig.length) + " chars");

if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, out, "utf8");
console.log("Written: " + W);
