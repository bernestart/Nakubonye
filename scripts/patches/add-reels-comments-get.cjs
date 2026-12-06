"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const W = path.resolve(__dirname, "../../backend/_worker.js");
const BLOCK = path.join(__dirname, "reels-comments-paginated.txt");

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
if (count(orig, '(path === "/api/reels/comments" || path === "/api/reels/comments/replies")') !== 0) stop("/api/reels/comments already in worker. Nothing written.");
if (count(orig, '"/api/reels/comments/replies"') !== 0) stop("/api/reels/comments/replies already in worker. Nothing written.");

// Insert before the secured write route
const ANCHOR = '      if (path === "/api/reels/comments/action" && request.method === "POST") {';
requireUnique(orig, "comments/action anchor", ANCHOR);
const at = lineStart(orig, orig.indexOf(ANCHOR));

const out = orig.slice(0, at) + block + orig.slice(at);

// Invariants
const COMBINED = '(path === "/api/reels/comments" || path === "/api/reels/comments/replies")';
if (count(out, COMBINED) !== 1) stop("combined GET route guard count is " + count(out, COMBINED) + "; expected 1.");
if (count(out, 'path === "/api/reels/comments"') !== 2) stop("bare path should appear twice (guard + root branch), found " + count(out, 'path === "/api/reels/comments"') + ".");
if (count(out, 'path === "/api/reels/comments/action"') !== 1) stop("action route count changed.");
if (count(out, '"/api/reels/comments/replies"') !== 1) stop("replies path should appear exactly once.");
if (out.indexOf(COMBINED) > out.indexOf('path === "/api/reels/comments/action"')) {
  stop("GET route landed after action route.");
}

const rs = out.indexOf(COMBINED);
const re = out.indexOf('path === "/api/reels/comments/action"');
const region = out.slice(rs, re);

for (const m of [
  "getSessionUser(request, env, url)",
  "loadVisibleReel",
  "who_can_see_reels = 'following'",
  "who_can_see_reels = 'followers'",
  "can_comment",
  "rn <= 2",
  "LIMIT $6::int",
  "LIMIT $5::int",
  "REEL_COMMENTS_LOAD_FAILED",
  "has_more",
]) {
  if (!region.includes(m)) stop("route region lacks: " + m);
}

if (region.includes('searchParams.get("myId")')) stop("route accepts client myId.");
if (region.includes("error: err.message")) stop("raw DB error returned to client.");

console.log("Inserting GET /api/reels/comments and /api/reels/comments/replies before action route");
console.log("  - root comments: keyset paginated, 20 default / 50 max, as_of frozen");
console.log("  - two-reply preview per root, reply_count included");
console.log("  - replies: keyset paginated, separate endpoint");
console.log("  - reel visibility and can_comment enforced server-side");
console.log("  - blocks, mutes, following/followers both directions");
console.log("Block: " + block.length + " chars");
console.log("Delta: " + (out.length - orig.length) + " chars");

if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, out, "utf8");
console.log("Written: " + W);
