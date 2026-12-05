"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const FILE = path.resolve(__dirname, "../../src/screens/Reels.jsx");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }

const orig = fs.readFileSync(FILE, "utf8");
let out = orig;

// Safety: supabase must NOT be imported in this file (it was removed earlier).
if (/^\s*import\s*\{[^}]*\bsupabase\b[^}]*\}\s*from/m.test(out)) {
  stop("Reels.jsx still imports supabase; this patch assumes the import is already gone.");
}

const A = "const __authorIds";
const B = "const __prefsMap";
if (count(out, A) !== 1) stop("__authorIds anchor found " + count(out, A) + " times; expected 1.");
if (count(out, B) !== 1) stop("__prefsMap anchor found " + count(out, B) + " times; expected 1.");

const s = out.lastIndexOf("\n", out.indexOf(A)) + 1;
let e = out.indexOf("\n", out.indexOf(B));
if (e === -1) stop("could not find end of __prefsMap line.");
e += 1;
if (!(s < e)) stop("anchors out of order.");

const removed = out.slice(s, e);
if (!removed.includes('from("user_settings")')) stop("block does not contain the user_settings read; wrong region.");
if (!removed.includes("who_can_see_reels")) stop("block does not contain who_can_see_reels; wrong region.");
if (removed.length > 900) stop("block is " + removed.length + " chars, expected under 900.");

const indent = (out.slice(s).match(/^[ \t]*/) || [""])[0];
const replacement =
  indent + "// Author reel-visibility is enforced server-side (get_suggested_reels + /api/feed/loadMore).\n" +
  indent + "const __prefsMap = new Map()\n";

out = out.slice(0, s) + replacement + out.slice(e);

if (count(out, 'from("user_settings")') !== 0) stop("user_settings read still present.");
if (/\bsupabase\b/.test(out)) stop("supabase still referenced in Reels.jsx.");
if (count(out, "__prefsMap") < 2) stop("__prefsMap is no longer used by the filter; check the file.");

console.log("Reels.jsx: removed " + removed.length + " chars of dead code, delta " + (out.length - orig.length));
console.log("  - dead supabase user_settings read deleted (supabase was undefined here, call always threw)");
console.log("  - __prefsMap kept as empty Map so the existing filter still compiles and defaults to 'everyone'");
if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(FILE, out, "utf8");
console.log("Written: " + FILE);
