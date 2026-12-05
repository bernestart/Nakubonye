"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const W = path.resolve(__dirname, "../../backend/_worker.js");
const BLOCK = path.join(__dirname, "comment-reactions-secure.txt");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}
function lineStart(s, idx) { return s.lastIndexOf("\n", idx) + 1; }

const orig = fs.readFileSync(W, "utf8");
const block = fs.readFileSync(BLOCK, "utf8").replace(/\s+$/, "") + "\n\n";

// Precondition: dead duplicate already removed
if (count(orig, 'path === "/api/comment_reactions"') !== 1) {
  stop("expected exactly 1 /api/comment_reactions route (run remove-dead-generic-comment-routes first). Nothing written.");
}
if (count(orig, "await req.json()") !== 0) stop("dead req.json() routes still present; run the removal patch first. Nothing written.");

const START = "// 10) POST /api/comment_reactions";
const END = "// 11) POST /api/comments";
requireUnique(orig, "route 10 start", START);
requireUnique(orig, "route 11 start", END);

const s = lineStart(orig, orig.indexOf(START));
const e = lineStart(orig, orig.indexOf(END));
if (!(s < e)) stop("anchors out of order. Nothing written.");

const old = orig.slice(s, e);
if (old.length > 2500) stop("old block is " + old.length + " chars, expected under 2500. Nothing written.");
for (const m of ['path === "/api/comment_reactions"', 'b.action === "update"', "community_comment_reactions", "user_comment_reactions"]) {
  if (!old.includes(m)) stop("old block lacks: " + m + ". Nothing written.");
}

const out = orig.slice(0, s) + block + orig.slice(e);

// Invariants
if (count(out, 'path === "/api/comment_reactions"') !== 1) stop("route count changed.");
const ns = out.indexOf('path === "/api/comment_reactions"');
const region = out.slice(ns, out.indexOf(END, ns));
if (!region.includes("getSessionUser(request, env, url)")) stop("new route does not authenticate.");
if (!region.includes("reel_comment_reactions")) stop("reel source missing.");
if (!region.includes("ON CONFLICT (comment_id, user_id) DO UPDATE")) stop("upsert missing.");
if (region.includes("error: e.message") || region.includes("error: err.message")) stop("raw error message still returned to client.");
if (count(out, END) !== 1) stop("route 11 anchor lost.");

console.log("Old block: " + old.length + " chars, new block: " + block.length + " chars");
console.log("  - sources: personal | community | reel (fixed map)");
console.log("  - actions: set | remove (insert/update kept as aliases)");
console.log("  - comment must exist, not deleted, author not blocked; reel comments also need a visible reel");
console.log("  - generic error codes, no raw DB messages");
console.log("Delta: " + (out.length - orig.length) + " chars");
if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, out, "utf8");
console.log("Written: " + W);
