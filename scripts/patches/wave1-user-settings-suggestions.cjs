"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const ROOT = path.resolve(__dirname, "../..");
const W = path.join(ROOT, "backend/_worker.js");
const OS = path.join(ROOT, "src/screens/OnboardingSuggestions.jsx");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}

// ============================================================================
// WORKER: harden GET /api/profile/suggested (scoped to route 34 only)
// ============================================================================
const wOrig = fs.readFileSync(W, "utf8");
const R_START = "// 34. GET /api/profile/suggested";
const R_END = "// 35. POST /api/profile/like";
requireUnique(wOrig, "route 34 start", R_START);
requireUnique(wOrig, "route 35 start", R_END);
const rs = wOrig.indexOf(R_START);
const re = wOrig.indexOf(R_END);
if (!(rs < re)) stop("route anchors out of order. Nothing written.");
let route = wOrig.slice(rs, re);
if (route.length > 4000) stop("route 34 block is " + route.length + " chars, expected under 4000. Nothing written.");
if (route.includes("discoverable_suggestions")) stop("route 34 already filters discoverable_suggestions. Nothing written.");

const A_SELECT = "COALESCE(mc.mutual_count, 0) AS mutual_count";
const A_JOIN = "LEFT JOIN mutual_counts mc ON mc.candidate_id = p.id";
const A_WHERE = "AND p.is_active = true";
requireUnique(route, "route 34 select anchor", A_SELECT);
requireUnique(route, "route 34 join anchor", A_JOIN);
requireUnique(route, "route 34 where anchor", A_WHERE);

route = route.replace(A_SELECT, A_SELECT + ",\n                 (SELECT pp.storage_path FROM profile_photos pp WHERE pp.user_id = p.id ORDER BY pp.is_primary DESC, pp.display_order ASC LIMIT 1) AS photo_path");
route = route.replace(A_JOIN, A_JOIN + "\n          LEFT JOIN user_settings us ON us.user_id = p.id");
route = route.replace(A_WHERE, A_WHERE + "\n            AND COALESCE(us.discoverable_suggestions, true) = true");

const w = wOrig.slice(0, rs) + route + wOrig.slice(re);
if (count(w, "COALESCE(us.discoverable_suggestions, true) = true") < 1) stop("worker: discoverable filter missing after patch.");
if (!route.includes("AS photo_path")) stop("worker: photo_path missing after patch.");

// ============================================================================
// FRONTEND: OnboardingSuggestions.jsx people block -> GET /api/profile/suggested
// ============================================================================
const osOrig = fs.readFileSync(OS, "utf8");
let os = osOrig;

const SUPA_IMPORT = 'import { supabase } from "../lib/supabase"';
requireUnique(os, "supabase import", SUPA_IMPORT);
if (!/\bAPI_BASE_URL\b/.test(os)) {
  os = os.replace(SUPA_IMPORT, SUPA_IMPORT + '\nimport { API_BASE_URL } from "../lib/api"');
}

const P_START = "// People — use the PYMK RPC";
const P_END = "// Communities — top by member count";
requireUnique(os, "people block start", P_START);
requireUnique(os, "communities block start", P_END);
const ps = os.indexOf(P_START);
const pe = os.indexOf(P_END);
if (!(ps < pe)) stop("people block anchors out of order. Nothing written.");
const oldPeople = os.slice(ps, pe);
if (!oldPeople.includes("get_pymk_profiles") || !oldPeople.includes('from("user_settings")')) {
  stop("people block is not the expected RPC + fallback version. Nothing written.");
}
if (oldPeople.length > 3500) stop("people block is " + oldPeople.length + " chars, expected under 3500. Nothing written.");

const NEW_PEOPLE = [
  "// People — server PYMK (blocks + discoverable_suggestions enforced in worker SQL)",
  "      let list = []",
  "      try {",
  '        const res = await fetch(API_BASE_URL + "/api/profile/suggested?limit=12")',
  "        const j = await res.json().catch(() => null)",
  "        if (res.ok && j && j.success && Array.isArray(j.data)) {",
  "          list = j.data.map((r) => ({",
  "            id: r.id,",
  "            display_name: r.display_name,",
  "            username: r.username,",
  "            is_verified: r.is_verified,",
  "            city: r.city,",
  "            _photo: r.photo_path ? publicPhotoUrl(r.photo_path) : null,",
  "          }))",
  "        }",
  "      } catch (e) {",
  '        console.warn("[onboarding] suggestions failed: " + String((e && e.message) || e).slice(0, 120))',
  "      }",
  "",
  "      ",
].join("\n");
os = os.slice(0, ps) + NEW_PEOPLE + os.slice(pe);

if (count(os, 'from("user_settings")') !== 0) stop("OS: user_settings read still present.");
if (os.includes("get_pymk_profiles")) stop("OS: RPC call still present.");
if (count(os, "/api/profile/suggested") !== 1) stop("OS: expected exactly one /api/profile/suggested call.");
if (!os.includes('from("communities")') || !os.includes('from("community_memberships")')) stop("OS: communities code was touched; it belongs to wave 4.");

// ============================================================================
console.log("Worker route 34: delta " + (w.length - wOrig.length) + " chars (discoverable filter + photo_path)");
console.log("OnboardingSuggestions.jsx: delta " + (os.length - osOrig.length) + " chars (RPC + fallback -> /api/profile/suggested)");
if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, w, "utf8");
fs.writeFileSync(OS, os, "utf8");
console.log("Written: " + W);
console.log("Written: " + OS);
