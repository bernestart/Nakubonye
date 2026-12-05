"use strict";

const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const ROOT = path.resolve(__dirname, "../..");
const WORKER = path.join(ROOT, "backend/_worker.js");

function stop(message) {
  console.error("STOP: " + message);
  process.exit(1);
}

function count(source, needle) {
  return source.split(needle).length - 1;
}

function requireUnique(source, label, needle) {
  const found = count(source, needle);
  if (found !== 1) {
    stop(label + " found " + found + " times; expected exactly 1. Nothing written.");
  }
}

function readBlock(name) {
  return fs.readFileSync(path.join(__dirname, name), "utf8").replace(/\s+$/, "") + "\n\n";
}

function replaceRegion(source, label, startAnchor, endAnchor, replacement, checks) {
  requireUnique(source, label + " start", startAnchor);
  requireUnique(source, label + " end", endAnchor);

  const start = source.indexOf(startAnchor);
  const end = source.indexOf(endAnchor, start);

  if (!(start < end)) {
    stop(label + " anchors are out of order. Nothing written.");
  }

  const old = source.slice(start, end);
  if (old.length > 12000) {
    stop(label + " region is unexpectedly large: " + old.length + " chars.");
  }

  for (const check of checks) {
    if (!old.includes(check)) {
      stop(label + " region lacks expected text: " + check);
    }
  }

  return source.slice(0, start) + replacement + source.slice(end);
}

const original = fs.readFileSync(WORKER, "utf8");
let output = original;

const actionBlock = readBlock("reels-secure-action.txt");
const detailBlock = readBlock("reels-secure-detail.txt");
const commentsBlock = readBlock("reels-secure-comments.txt");

// 1. /api/reels/action up to the route-31 comment.
output = replaceRegion(
  output,
  "reels action",
  '      if (path === "/api/reels/action" && request.method === "POST") {',
  "      // 31. PHASE T3: Reel Detail BFF",
  actionBlock,
  [
    "targetUserId",
    "INSERT INTO reel_views",
    "action === 'notify'",
  ]
);

// 2. Route 31, including its heading, up to route 32.
output = replaceRegion(
  output,
  "reels detail",
  "      // 31. PHASE T3: Reel Detail BFF",
  "      // 32. PHASE T3: Post Comments Actions",
  detailBlock,
  [
    'url.searchParams.get("myId")',
    'url.searchParams.get("userId")',
    "authorPhoto",
  ]
);

// 3. Route 33, including its heading, up to route 34.
output = replaceRegion(
  output,
  "reel comments",
  "      // 33. PHASE T3: Reel Comments Actions",
  "      // 34. PHASE T3: Comment Reactions",
  commentsBlock,
  [
    "await req.json()",
    "reel_comments",
    "userId",
  ]
);

// Final invariants.
if (count(output, 'path === "/api/reels/action"') !== 1) {
  stop("expected exactly one /api/reels/action route.");
}
if (count(output, 'path === "/api/reels/detail"') !== 1) {
  stop("expected exactly one /api/reels/detail route.");
}
if (count(output, 'path === "/api/reels/comments/action"') !== 1) {
  stop("expected exactly one /api/reels/comments/action route.");
}

const actionStart = output.indexOf('path === "/api/reels/action"');
const detailStart = output.indexOf('path === "/api/reels/detail"');
const commentsStart = output.indexOf('path === "/api/reels/comments/action"');

for (const [label, start] of [
  ["action", actionStart],
  ["detail", detailStart],
  ["comments", commentsStart],
]) {
  const scope = output.slice(start, start + 14000);
  if (!scope.includes("getSessionUser(request, env, url)")) {
    stop(label + " route does not authenticate.");
  }
}

if (output.slice(actionStart, detailStart).includes("targetUserId")) {
  stop("client targetUserId remains authoritative in reels action.");
}
if (output.slice(detailStart, commentsStart).includes('searchParams.get("myId")')) {
  stop("client myId remains in reels detail.");
}
if (output.slice(commentsStart, output.indexOf("// 34. PHASE T3", commentsStart)).includes("req.json()")) {
  stop("reel comments still use undefined req.");
}
if (!output.includes("ON CONFLICT (reel_id, user_id) DO NOTHING")) {
  stop("idempotent reel like/save writes are missing.");
}
if (!output.includes("NOT EXISTS (\n                SELECT 1\n                FROM blocks")) {
  stop("block enforcement is missing from secure routes.");
}

console.log("Changes prepared:");
console.log("  1. /api/reels/action: authenticated actor, visibility check, idempotent writes");
console.log("  2. reel-like notification moved into authenticated like action");
console.log("  3. legacy notify + like_user converted to safe rollout no-ops");
console.log("  4. /api/reels/detail: session-derived state and server-derived author");
console.log("  5. /api/reels/comments/action: repaired req bug, ownership and moderation enforced");
console.log("Delta: " + (output.length - original.length) + " chars");

if (DRY) {
  console.log("DRY RUN: nothing written.");
  process.exit(0);
}

fs.writeFileSync(WORKER, output, "utf8");
console.log("Written: " + WORKER);
