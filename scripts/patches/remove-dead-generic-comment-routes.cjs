"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const W = path.resolve(__dirname, "../../backend/_worker.js");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}
function lineStart(s, idx) { return s.lastIndexOf("\n", idx) + 1; }

function removeRegion(src, label, startText, endText, mustContain) {
  requireUnique(src, label + " start", startText);
  requireUnique(src, label + " end", endText);
  const s = lineStart(src, src.indexOf(startText));
  const e = lineStart(src, src.indexOf(endText));
  if (!(s < e)) stop(label + " anchors out of order. Nothing written.");
  const block = src.slice(s, e);
  if (block.length > 2500) stop(label + " block is " + block.length + " chars, expected under 2500. Nothing written.");
  for (const m of mustContain) if (!block.includes(m)) stop(label + " block lacks: " + m + ". Nothing written.");
  console.log("  - " + label + ": removing " + block.length + " chars");
  return src.slice(0, s) + src.slice(e);
}

const orig = fs.readFileSync(W, "utf8");
const liveReactionsBefore = count(orig, 'path === "/api/comment_reactions"');
if (liveReactionsBefore !== 2) stop("expected 2 /api/comment_reactions definitions, found " + liveReactionsBefore + ". Nothing written.");

let out = orig;

// Route 32: generic comments action (dead: req undefined, raw ${table})
out = removeRegion(out, "route 32 /api/comments/action",
  "// 32. PHASE T3: Post Comments Actions",
  "// 33. PHASE T3: Reel Comments Actions",
  ['path === "/api/comments/action"', "await req.json()", "${table}"]);

// Route 34: duplicate comment_reactions (dead: shadowed by line ~3049, req undefined, raw ${table})
out = removeRegion(out, "route 34 duplicate /api/comment_reactions",
  "// 34. PHASE T3: Comment Reactions",
  "// WAVE-1: drafts routes",
  ['path === "/api/comment_reactions"', "await req.json()", "${table}"]);

// Invariants
if (count(out, 'path === "/api/comments/action"') !== 0) stop("comments/action still present.");
if (count(out, 'path === "/api/comment_reactions"') !== 1) stop("expected exactly 1 comment_reactions route left (the live one).");
if (count(out, "await req.json()") !== 0) stop("undefined req.json() still present somewhere.");
if (count(out, 'path === "/api/reels/comments/action"') !== 1) stop("secured reel comments route was touched.");
if (count(out, "// WAVE-1: drafts routes") !== 1) stop("drafts anchor lost.");

console.log("Delta: " + (out.length - orig.length) + " chars");
if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, out, "utf8");
console.log("Written: " + W);
