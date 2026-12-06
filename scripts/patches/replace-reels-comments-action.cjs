"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const W = path.resolve(__dirname, "../../backend/_worker.js");
const BLOCK = path.join(__dirname, "reels-comments-action-v2.txt");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function lineStart(s, idx) { return s.lastIndexOf("\n", idx) + 1; }

const orig = fs.readFileSync(W, "utf8");
const block = fs.readFileSync(BLOCK, "utf8").replace(/\s+$/, "") + "\n\n";

const START = '      if (path === "/api/reels/comments/action" && request.method === "POST") {';
const END = "      // WAVE-1: drafts routes.";

if (count(orig, START) !== 1) stop("action route start found " + count(orig, START) + " times; expected 1.");
if (count(orig, END) !== 1) stop("drafts anchor found " + count(orig, END) + " times; expected 1.");
if (count(block, START) !== 1) stop("replacement block does not contain exactly one action route start.");

const s = lineStart(orig, orig.indexOf(START));
const e = lineStart(orig, orig.indexOf(END));
if (!(s < e)) stop("anchors out of order.");

const old = orig.slice(s, e);
if (old.length < 5000 || old.length > 16000) stop("old action block length unexpected: " + old.length);
for (const m of [
  'new Set(["insert", "delete", "soft_delete", "pin", "unpin"])',
  "COALESCE(r.allow_comments, true) = true",
  "RETURNING id, reel_id, user_id, content, created_at",
]) {
  if (!old.includes(m)) stop("old action route lacks expected text: " + m);
}

for (const m of [
  '"insert", "edit", "delete", "soft_delete", "pin", "unpin"',
  "public.can_comment($2::uuid, r.user_id)",
  "FROM user_mutes um",
  "FROM reel_hides rh",
  "PARENT_NOT_FOUND",
  "UPDATE reel_comments\n              SET content = $3, edited_at = NOW()",
  "SET deleted_at = NOW(), content = '', pinned_at = NULL",
  "INSERT INTO notifications",
  "'reel_comment'",
  "PIN_CONFLICT",
  "REEL_COMMENT_ACTION_FAILED",
]) {
  if (!block.includes(m)) stop("replacement action route lacks: " + m);
}

const out = orig.slice(0, s) + block + orig.slice(e);

if (count(out, 'path === "/api/reels/comments/action"') !== 1) stop("action route count changed.");
if (count(out, 'path === "/api/reels/comments"') !== 2) stop("GET comments route count changed.");
if (count(out, 'path === "/api/reels/comments/replies"') !== 1) stop("GET replies route count changed.");

const ns = out.indexOf(START);
const ne = out.indexOf(END, ns);
const region = out.slice(ns, ne);
if (region.includes("await req.json()")) stop("undefined req returned.");
if (region.includes("error: err.message")) stop("raw DB error returned to client.");
if (!region.includes("reply_to_id")) stop("reply support missing.");
if (!region.includes("owner_allows_comment")) stop("can_comment result missing.");

console.log("Replacing /api/reels/comments/action");
console.log("  - insert: 500-char cap, replies, can_comment, allow_comments, mute/hide/block visibility");
console.log("  - edit: author only");
console.log("  - delete/soft_delete: author or reel owner, keeps thread placeholder");
console.log("  - pin/unpin: reel owner only, root comments only, one-pin index conflict handled");
console.log("  - notifications: reel_comment, ref_id = reel id, ref_type = reel");
console.log("Old block: " + old.length + " chars");
console.log("New block: " + block.length + " chars");
console.log("Delta: " + (out.length - orig.length) + " chars");

if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, out, "utf8");
console.log("Written: " + W);
