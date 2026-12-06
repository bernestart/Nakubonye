"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const ROOT = path.resolve(__dirname, "../..");
const FILE = path.join(ROOT, "src/lib/settings.jsx");
const REPL = path.join(__dirname, "settings-provider-replacement.txt");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }

const orig = fs.readFileSync(FILE, "utf8");
const next = fs.readFileSync(REPL, "utf8");

// Preconditions: the file must still be the unwired stub
if (!orig.includes("// TODO: Wire to Neon /api/settings")) stop("settings.jsx is not the expected stub (TODO marker missing). Nothing written.");
if (count(orig, "export const AUDIENCE_LEVELS = ['Public', 'Friends', 'Only Me']") !== 1) stop("legacy AUDIENCE_LEVELS label array not found. Nothing written.");
if (orig.includes("/api/user-settings")) stop("settings.jsx already calls /api/user-settings. Nothing written.");
if (orig.length > 2500) stop("settings.jsx is " + orig.length + " chars, expected the small stub. Nothing written.");

// Replacement sanity
for (const m of [
  "export function SettingsProvider",
  "export function useSettings",
  "export const AUDIENCE_LEVELS",
  "export const PROFILE_VISIBILITY_LEVELS",
  "export const LOCATION_LEVELS",
  "export const REQUEST_LEVELS",
  "export const TAG_LEVELS",
  "export const VISIBILITY_LEVELS",
  "GET-less load guard",
].slice(0, 8)) {
  if (!next.includes(m)) stop("replacement lacks: " + m);
}
if (count(next, "/api/user-settings") !== 2) stop("replacement must call /api/user-settings exactly twice (GET + PATCH).");
if (!next.includes("fieldVersionRef")) stop("replacement lacks per-field version guard.");
if (!/\{ id: "followers", label: "People I follow" \}/.test(next)) stop("replacement lacks canonical followers option.");

// Every export the stub had must still exist
for (const name of ["SettingsProvider","useSettings","AUDIENCE_LEVELS","PROFILE_VISIBILITY_LEVELS","LOCATION_LEVELS","REQUEST_LEVELS","TAG_LEVELS","VISIBILITY_LEVELS"]) {
  if (!orig.includes(name)) stop("precondition: stub missing export " + name);
  if (!next.includes(name)) stop("replacement missing export " + name);
}

console.log("src/lib/settings.jsx");
console.log("  old: " + orig.length + " chars (unwired stub, label-only constants)");
console.log("  new: " + next.length + " chars");
console.log("Changes:");
console.log("  + loads via GET /api/user-settings on session change");
console.log("  + update(patch) via PATCH /api/user-settings, optimistic with rollback");
console.log("  + stale-response guard on session switch");
console.log("  + per-field version guard so an old failed save cannot revert a newer one");
console.log("  + constants become { id, label } objects with canonical ids");
console.log("  + useSettings throws if used outside the provider");
console.log("Delta: " + (next.length - orig.length) + " chars");

if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(FILE, next, "utf8");
console.log("Written: " + FILE);
