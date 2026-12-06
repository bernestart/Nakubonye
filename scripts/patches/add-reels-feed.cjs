"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const W = path.resolve(__dirname, "../../backend/_worker.js");
const BLOCK = path.join(__dirname, "reels-feed-route.txt");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}
function lineStart(s, idx) { return s.lastIndexOf("\n", idx) + 1; }

const orig = fs.readFileSync(W, "utf8");
const block = fs.readFileSync(BLOCK, "utf8").replace(/\s+$/, "") + "\n\n";

// Must not already exist
if (count(orig, '/api/reels/feed') !== 0) stop("/api/reels/feed already present in worker. Nothing written.");

// Insert immediately before the hardened bulk route
const ANCHOR = "// 39. POST /api/reels/bulk";
requireUnique(orig, "bulk route anchor", ANCHOR);
const at = lineStart(orig, orig.indexOf(ANCHOR));

// The anchor comment must sit alone on its line
const prevNl = orig.lastIndexOf("\n", at - 1);
const between = orig.slice(at, orig.indexOf(ANCHOR));
if (!/^[ \t]*$/.test(between)) stop("bulk anchor is not alone on its line. Nothing written.");

const out = orig.slice(0, at) + block + orig.slice(at);

// Invariants
if (count(out, 'path === "/api/reels/feed"') !== 1) stop("expected exactly one /api/reels/feed route.");
if (count(out, 'path === "/api/reels/bulk"') !== 1) stop("bulk route count changed.");
if (count(out, ANCHOR) !== 1) stop("bulk anchor count changed.");
if (out.indexOf('path === "/api/reels/feed"') > out.indexOf('path === "/api/reels/bulk"')) stop("feed route landed after bulk route.");

const fs_ = out.indexOf('path === "/api/reels/feed"');
const fe = out.indexOf('path === "/api/reels/bulk"');
const region = out.slice(fs_, fe);
for (const m of [
  "getSessionUser(request, env, url)",
  "FROM blocks b",
  "FROM user_mutes um",
  "FROM reel_hides rh",
  "us.who_can_see_reels",
  "feed_score",
  "REELS_FEED_FAILED",
]) {
  if (!region.includes(m)) stop("feed route lacks: " + m);
}
if (region.includes('searchParams.get("myId")')) stop("feed route accepts client myId.");
if (region.includes("error: err.message")) stop("feed route returns raw DB error to client.");

console.log("Inserting GET /api/reels/feed before route 39 (bulk)");
console.log("  - tabs: foryou | following | watch");
console.log("  - keyset cursor for following/watch, frozen as_of score cursor for foryou");
console.log("  - blocks, user_mutes, reel_hides, audience, who_can_see_reels all enforced in SQL");
console.log("  - enrichment batched: no N+1");
console.log("Block: " + block.length + " chars");
console.log("Delta: " + (out.length - orig.length) + " chars");

if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, out, "utf8");
console.log("Written: " + W);
