"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const W = path.resolve(__dirname, "../../backend/_worker.js");
const BLOCK = path.join(__dirname, "wave1-user-settings-block.txt");

function stop(msg) { console.error("STOP: " + msg); process.exit(1); }
function count(hay, needle) { return hay.split(needle).length - 1; }

const src = fs.readFileSync(W, "utf8");
const block = fs.readFileSync(BLOCK, "utf8").replace(/\s+$/, "");

const START = "// 21. PATCH /api/user-settings — update user_settings (whitelist fields)";
const END = "// 22. GET|PATCH /api/profile/privacy — is_private";
const OLDMARK = 'const allowed = ["show_activity_status", "show_read_receipts"];';

for (const pair of [["START", START], ["END", END], ["OLDMARK", OLDMARK]]) {
  const c = count(src, pair[1]);
  if (c !== 1) stop("anchor " + pair[0] + " found " + c + " times, need exactly 1. Nothing written.");
}
if (count(src, "/api/user-settings/bulk-privacy") !== 0) stop("bulk-privacy already present. Nothing written.");

const s = src.indexOf(START);
const e = src.indexOf(END);
if (!(s < e)) stop("anchors out of order. Nothing written.");

const old = src.slice(s, e);
if (!old.includes(OLDMARK)) stop("old block does not contain the 2-field whitelist. Nothing written.");
if (old.length > 3000) stop("old block is " + old.length + " chars, expected under 3000. Nothing written.");

const out = src.slice(0, s) + block + "\n\n      " + src.slice(e);

console.log("Old block: " + old.length + " chars, new block: " + block.length + " chars");
console.log("Delta: " + (out.length - src.length) + " chars");
if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, out, "utf8");
console.log("Written: " + W);
