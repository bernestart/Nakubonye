"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const FILE = path.resolve(__dirname, "../../src/screens/Online.jsx");
const REF = path.resolve(__dirname, "../../src/screens/Messages.jsx");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}
function lineBounds(s, idx) {
  const a = s.lastIndexOf("\n", idx) + 1;
  let b = s.indexOf("\n", idx);
  if (b === -1) b = s.length; else b += 1;
  return [a, b];
}

const original = fs.readFileSync(FILE, "utf8");
const ref = fs.readFileSync(REF, "utf8");
let out = original;

// 0. API_BASE_URL import, copied from a sibling screen
const m = ref.match(/^import[^\n]*\bAPI_BASE_URL\b[^\n]*$/m);
if (!m) stop("could not find API_BASE_URL import in Messages.jsx. Nothing written.");
const API_IMPORT = m[0];
const hasApi = /\bAPI_BASE_URL\b/.test(original.split("export default function Online")[0]);

// 1. Replace the supabase import line (or remove it if API_BASE_URL already imported)
const SUPA_IMPORT = 'import { supabase } from "../lib/supabase"';
requireUnique(out, "supabase import", SUPA_IMPORT);
{
  const [a, b] = lineBounds(out, out.indexOf(SUPA_IMPORT));
  out = out.slice(0, a) + (hasApi ? "" : API_IMPORT + "\n") + out.slice(b);
}

// 2. Delete filterVisibleOnline (browser-side privacy filter)
const FN_START = "async function filterVisibleOnline(";
const COMP_START = "export default function Online() {";
requireUnique(out, "filterVisibleOnline", FN_START);
requireUnique(out, "Online component", COMP_START);
{
  const s = out.indexOf(FN_START);
  const e = out.indexOf(COMP_START);
  if (!(s < e)) stop("filterVisibleOnline is not above the component. Nothing written.");
  const removed = out.slice(s, e);
  if (!removed.includes("who_can_see_online")) stop("function body is not the expected privacy filter. Nothing written.");
  out = out.slice(0, s) + out.slice(e);
}

// 3. Replace load() with the BFF call
const LOAD_START = "const load = useCallback(async () => {";
const LOAD_END = "}, [myId])";
requireUnique(out, "load callback", LOAD_START);
{
  const s = out.indexOf(LOAD_START);
  const e = out.indexOf(LOAD_END, s);
  if (e === -1) stop("end of load callback not found. Nothing written.");
  const oldLoad = out.slice(s, e + LOAD_END.length);
  if (!oldLoad.includes('from("profiles")') || !oldLoad.includes("filterVisibleOnline(list, myId)")) {
    stop("load callback is not the expected Supabase version. Nothing written.");
  }
  if (oldLoad.length > 2500) stop("load callback is " + oldLoad.length + " chars, expected under 2500. Nothing written.");
  const NEW_LOAD = [
    "const load = useCallback(async () => {",
    "    if (!myId) return",
    "    setLoading(true)",
    "    try {",
    '      const res = await fetch(API_BASE_URL + "/api/online")',
    "      const j = await res.json().catch(() => null)",
    '      if (!res.ok || !j || !j.success) throw new Error((j && j.error) || "HTTP " + res.status)',
    "      setPeople((j.people || []).map((u) => ({ ...u, photo_url: publicPhotoUrl(u.photo_path) })))",
    "    } catch (e) {",
    '      console.warn("[online] load failed: " + String((e && e.message) || e).slice(0, 120))',
    "    } finally {",
    "      setLoading(false)",
    "    }",
    "  }, [myId])",
  ].join("\n");
  out = out.slice(0, s) + NEW_LOAD + out.slice(e + LOAD_END.length);
}

// Invariants
if (/\bsupabase\b/.test(out)) stop("supabase reference still present in Online.jsx.");
if (out.includes("filterVisibleOnline")) stop("filterVisibleOnline still referenced.");
if (count(out, '"/api/online"') !== 1) stop("expected exactly one /api/online call.");
if (!/\bAPI_BASE_URL\b/.test(out.split("export default function Online")[0])) stop("API_BASE_URL not imported.");

console.log("Changes prepared:");
console.log("  1. supabase import " + (hasApi ? "removed" : "replaced with: " + API_IMPORT));
console.log("  2. filterVisibleOnline removed (privacy now enforced in worker SQL)");
console.log("  3. load() now calls GET /api/online");
console.log("Delta: " + (out.length - original.length) + " chars");

if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(FILE, out, "utf8");
console.log("Written: " + FILE);
