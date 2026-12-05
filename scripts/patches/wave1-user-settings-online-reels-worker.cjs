"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const WORKER = path.resolve(__dirname, "../../backend/_worker.js");
const ROUTE_FILE = path.join(__dirname, "wave1-user-settings-online-route.txt");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}

const original = fs.readFileSync(WORKER, "utf8");
const onlineRoute = fs.readFileSync(ROUTE_FILE, "utf8");
let output = original;

// 1. Inbox online filter: "People I follow" means the owner follows the viewer
const OLD_FOLLOW_QUERY = 'R("SELECT following_id FROM follows WHERE follower_id = $1::uuid", U),';
const NEW_FOLLOW_QUERY = 'R("SELECT follower_id FROM follows WHERE following_id = $1::uuid", U),';
const OLD_FOLLOW_SET = 'const followSet = new Set(myFollows.map((f) => String(f.following_id)));';
const NEW_FOLLOW_SET = 'const followSet = new Set(myFollows.map((f) => String(f.follower_id)));';
requireUnique(output, "inbox follow-direction query", OLD_FOLLOW_QUERY);
requireUnique(output, "inbox follow-direction mapping", OLD_FOLLOW_SET);
output = output.replace(OLD_FOLLOW_QUERY, NEW_FOLLOW_QUERY);
output = output.replace(OLD_FOLLOW_SET, NEW_FOLLOW_SET);

// 2. Insert GET /api/online at the start of the WebSocket comment line (indent-agnostic)
const WS_ANCHOR = "// WEBSOCKET ROUTE (Real-Time Chat)";
requireUnique(output, "online insertion anchor", WS_ANCHOR);
if (count(output, 'path === "/api/online"') !== 0) stop("/api/online already exists. Nothing written.");
const wsIdx = output.indexOf(WS_ANCHOR);
const lineStart = output.lastIndexOf("\n", wsIdx) + 1;
const between = output.slice(lineStart, wsIdx);
if (!/^[ \t]*$/.test(between)) stop("WebSocket comment is not alone on its line (found code before it). Nothing written.");
output = output.slice(0, lineStart) + onlineRoute + output.slice(lineStart);

// 3. /api/feed/loadMore reels: blocks + who_can_see_reels enforced in SQL
const OLD_LOAD_MORE_REELS =
  'queryDatabase("SELECT id, user_id, video_url, thumbnail_url, caption, mirrored, cover_frame_time, created_at FROM reels WHERE is_active = true AND audience = \'public\' AND created_at < $1::timestamptz ORDER BY created_at DESC LIMIT 4", [cursor]),';
const NEW_LOAD_MORE_REELS =
  'queryDatabase("SELECT r.id, r.user_id, r.video_url, r.thumbnail_url, r.caption, r.mirrored, r.cover_frame_time, r.created_at FROM reels r LEFT JOIN user_settings us ON us.user_id = r.user_id WHERE r.is_active = true AND r.audience = \'public\' AND r.created_at < $1::timestamptz AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $2::uuid AND b.blocked_id = r.user_id) OR (b.blocker_id = r.user_id AND b.blocked_id = $2::uuid)) AND (r.user_id = $2::uuid OR COALESCE(us.who_can_see_reels, \'everyone\') = \'everyone\' OR (us.who_can_see_reels = \'matches\' AND EXISTS (SELECT 1 FROM matches m WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id) OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id))) OR (us.who_can_see_reels IN (\'following\', \'followers\') AND EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = r.user_id AND f.following_id = $2::uuid))) ORDER BY r.created_at DESC LIMIT 4", [cursor, myId]),';
requireUnique(output, "load-more reels query", OLD_LOAD_MORE_REELS);
output = output.replace(OLD_LOAD_MORE_REELS, NEW_LOAD_MORE_REELS);

// Final invariants
if (count(output, 'path === "/api/online"') !== 1) stop("expected exactly one /api/online route after patch.");
if (count(output, WS_ANCHOR) !== 1) stop("WebSocket anchor count changed.");
if (output.includes(OLD_FOLLOW_QUERY) || output.includes(OLD_FOLLOW_SET)) stop("old inbox follow direction remains.");
if (output.includes(OLD_LOAD_MORE_REELS)) stop("old unsecured load-more reels query remains.");
if (output.indexOf('path === "/api/online"') > output.indexOf(WS_ANCHOR)) stop("/api/online landed after the WebSocket route.");

console.log("Changes prepared:");
console.log("  1. Inbox online: 'People I follow' = owner follows viewer");
console.log("  2. GET /api/online inserted before WebSocket route (indent: " + JSON.stringify(between) + ")");
console.log("  3. /api/feed/loadMore reels: blocks + who_can_see_reels enforced");
console.log("Delta: " + (output.length - original.length) + " chars");

if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(WORKER, output, "utf8");
console.log("Written: " + WORKER);
