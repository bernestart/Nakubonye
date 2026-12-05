"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const FILE = path.resolve(__dirname, "../../src/components/ReelActionsSheet.jsx");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}

let out = fs.readFileSync(FILE, "utf8");
const orig = out;

// 1. Add API_BASE_URL import after the supabase import line, then remove supabase import.
const SUPA_IMPORT = 'import { supabase } from "../lib/supabase"';
requireUnique(out, "supabase import", SUPA_IMPORT);

// Does the file still need supabase for other tables (reel_hides, reel_reports, reel_saves, delete_my_reel rpc)?
const stillUsesSupabase =
  count(out, "supabase.from(") > 0 || count(out, "supabase.rpc(") > 0;
// The remix read is the only user_settings use; the others (hide/report/save/delete) are other waves.
// So we KEEP the supabase import and just add API_BASE_URL.
if (!/from\s+['"]\.\.\/lib\/api['"]/.test(out)) {
  out = out.replace(SUPA_IMPORT, SUPA_IMPORT + '\nimport { API_BASE_URL } from "../lib/api"');
}

// 2. Replace the author-remix-preference effect (Supabase user_settings -> bulk-privacy)
const OLD_EFFECT = `  // Fetch author-level allow_reel_remix preference
  useEffect(() => {
    if (!reel?.user_id) return
    let cancelled = false
    ;(async () => {
      try {
        const { data } = await supabase
          .from("user_settings")
          .select("allow_reel_remix")
          .eq("user_id", reel.user_id)
          .maybeSingle()
        if (!cancelled && data) setAuthorAllowsRemix(data.allow_reel_remix !== false)
      } catch {}
    })()
    return () => { cancelled = true }
  }, [reel?.user_id])`;

const NEW_EFFECT = `  // Fetch author-level allow_reel_remix preference (via BFF bulk-privacy)
  useEffect(() => {
    if (!reel?.user_id) return
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(\`\${API_BASE_URL}/api/user-settings/bulk-privacy\`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user_ids: [reel.user_id], fields: ["allow_reel_remix"] }),
        })
        const j = await res.json().catch(() => null)
        if (!cancelled && res.ok && j && j.success) {
          const row = j.privacy && j.privacy[reel.user_id]
          // Absent row = default = allowed
          setAuthorAllowsRemix(!row || row.allow_reel_remix !== false)
        }
      } catch {}
    })()
    return () => { cancelled = true }
  }, [reel?.user_id])`;

requireUnique(out, "remix preference effect", OLD_EFFECT);
out = out.replace(OLD_EFFECT, NEW_EFFECT);

// Invariants
if (count(out, 'from("user_settings")') !== 0) stop("user_settings Supabase read still present.");
if (count(out, "/api/user-settings/bulk-privacy") !== 1) stop("expected exactly one bulk-privacy call.");
if (!/\bAPI_BASE_URL\b/.test(out)) stop("API_BASE_URL not imported.");
// supabase import is intentionally kept for reel_hides/reel_reports/reel_saves/delete_my_reel (other waves).
if (stillUsesSupabase && !/import \{ supabase \}/.test(out)) stop("supabase import was removed but other tables still use it.");

console.log("ReelActionsSheet.jsx: delta " + (out.length - orig.length) + " chars");
console.log("  - allow_reel_remix read now via POST /api/user-settings/bulk-privacy");
console.log("  - supabase import kept (reel_hides/reel_reports/reel_saves/delete_my_reel are later waves)");
if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(FILE, out, "utf8");
console.log("Written: " + FILE);
