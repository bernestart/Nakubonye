"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const ROOT = path.resolve(__dirname, "../..");
const NS = path.join(ROOT, "src/screens/NotificationSettings.jsx");
const CI = path.join(ROOT, "src/screens/ChatInfo.jsx");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}

// ============================================================================
// FILE 1: NotificationSettings.jsx
// ============================================================================
let ns = fs.readFileSync(NS, "utf8");
const nsOrig = ns;

// 1a. Remove supabase import
const NS_SUPA_IMPORT = 'import { supabase } from "../lib/supabase"\n';
requireUnique(ns, "NS supabase import", NS_SUPA_IMPORT);
ns = ns.replace(NS_SUPA_IMPORT, "");

// 1b. Replace the load effect body (Supabase select + fallback init -> GET /api/user-settings)
const NS_LOAD_OLD = `      setLoading(true)
      const { data } = await supabase
        .from("user_settings")
        .select("notif_likes, notif_comments, notif_matches, notif_messages, notif_story_replies, notif_reel_activity, notif_commerce")
        .eq("user_id", myId)
        .maybeSingle()
      if (data) setSettings(data)
      else {
        await fetch(\`\${API_BASE_URL}/api/user-settings/init\`, { method: "POST" }).catch(() => {})
        setSettings({})
      }
      setLoading(false)`;

const NS_LOAD_NEW = `      setLoading(true)
      try {
        const res = await fetch(\`\${API_BASE_URL}/api/user-settings\`)
        const j = await res.json().catch(() => null)
        if (res.ok && j && j.success && j.settings) {
          const s = j.settings
          setSettings({
            notif_likes: s.notif_likes,
            notif_comments: s.notif_comments,
            notif_matches: s.notif_matches,
            notif_messages: s.notif_messages,
            notif_story_replies: s.notif_story_replies,
            notif_reel_activity: s.notif_reel_activity,
            notif_commerce: s.notif_commerce,
          })
        } else {
          setSettings({})
        }
      } catch (e) {
        console.warn("[notif-settings] load failed: " + String((e && e.message) || e).slice(0, 120))
        setSettings({})
      } finally {
        setLoading(false)
      }`;
requireUnique(ns, "NS load body", NS_LOAD_OLD);
ns = ns.replace(NS_LOAD_OLD, NS_LOAD_NEW);

// 1c. Replace the update() body (Supabase update -> PATCH /api/user-settings with optimistic rollback)
const NS_UPDATE_OLD = `  async function update(key, value) {
    setSettings((cur) => ({ ...cur, [key]: value }))
    await supabase
      .from("user_settings")
      .update({ [key]: value, updated_at: new Date().toISOString() })
      .eq("user_id", myId)
  }`;

const NS_UPDATE_NEW = `  async function update(key, value) {
    setSettings((cur) => {
      const prev = cur[key]
      ;(async () => {
        try {
          const res = await fetch(\`\${API_BASE_URL}/api/user-settings\`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ [key]: value }),
          })
          const j = await res.json().catch(() => null)
          if (!res.ok || !j || !j.success) throw new Error((j && j.error) || "HTTP " + res.status)
        } catch (e) {
          console.warn("[notif-settings] save failed: " + String((e && e.message) || e).slice(0, 120))
          setSettings((c) => ({ ...c, [key]: prev }))
        }
      })()
      return { ...cur, [key]: value }
    })
  }`;
requireUnique(ns, "NS update body", NS_UPDATE_OLD);
ns = ns.replace(NS_UPDATE_OLD, NS_UPDATE_NEW);

// NS invariants
if (/\bsupabase\b/.test(ns)) stop("NS: supabase still referenced.");
if (ns.includes("/api/user-settings/init")) stop("NS: /init call still present (should be removed — GET auto-creates).");
if (count(ns, "/api/user-settings") < 2) stop("NS: expected at least 2 /api/user-settings calls (GET + PATCH).");
if (!/\bAPI_BASE_URL\b/.test(ns)) stop("NS: API_BASE_URL import missing.");

// ============================================================================
// FILE 2: ChatInfo.jsx (only the two user_settings calls)
// ============================================================================
let ci = fs.readFileSync(CI, "utf8");
const ciOrig = ci;

// 2a. Replace the read of show_read_receipts (keep surrounding Promise.all as-is)
const CI_READ_OLD = `    // 4. User settings
    const { data: settings } = await supabase
      .from("user_settings")
      .select("show_read_receipts")
      .eq("user_id", myId)
      .maybeSingle()
    setReadReceipts(settings?.show_read_receipts !== false)`;

const CI_READ_NEW = `    // 4. User settings (via BFF)
    try {
      const sr = await fetch(\`\${API_BASE_URL}/api/user-settings\`)
      const sj = await sr.json().catch(() => null)
      const s = sr.ok && sj && sj.success ? sj.settings : null
      setReadReceipts(s ? s.show_read_receipts !== false : true)
    } catch (e) {
      console.warn("[chat-info] settings load failed: " + String((e && e.message) || e).slice(0, 120))
      setReadReceipts(true)
    }`;
requireUnique(ci, "CI read receipts load", CI_READ_OLD);
ci = ci.replace(CI_READ_OLD, CI_READ_NEW);

// 2b. Replace the write of show_read_receipts with PATCH + rollback
const CI_WRITE_OLD = `  async function toggleReadReceipts() {
    if (!myId || busy) return
    setBusy(true); tap("light")
    const next = !readReceipts
    setReadReceipts(next)
    await supabase.from("user_settings").update({ show_read_receipts: next }).eq("user_id", myId)
    setBusy(false)
  }`;

const CI_WRITE_NEW = `  async function toggleReadReceipts() {
    if (!myId || busy) return
    setBusy(true); tap("light")
    const prev = readReceipts
    const next = !readReceipts
    setReadReceipts(next)
    try {
      const res = await fetch(\`\${API_BASE_URL}/api/user-settings\`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ show_read_receipts: next }),
      })
      const j = await res.json().catch(() => null)
      if (!res.ok || !j || !j.success) throw new Error((j && j.error) || "HTTP " + res.status)
    } catch (e) {
      console.warn("[chat-info] toggle read receipts failed: " + String((e && e.message) || e).slice(0, 120))
      setReadReceipts(prev)
    }
    setBusy(false)
  }`;
requireUnique(ci, "CI read receipts toggle", CI_WRITE_OLD);
ci = ci.replace(CI_WRITE_OLD, CI_WRITE_NEW);

// ChatInfo needs API_BASE_URL; add it next to the lucide import if missing
if (!/from\s+['"]\.\.\/lib\/api['"]/.test(ci)) {
  const LUCIDE_ANCHOR = 'from "lucide-react"';
  requireUnique(ci, "CI lucide anchor", LUCIDE_ANCHOR);
  ci = ci.replace(LUCIDE_ANCHOR, LUCIDE_ANCHOR + '\nimport { API_BASE_URL } from "../lib/api"');
}

// CI invariants
if (count(ci, 'from("user_settings")') !== 0) stop("CI: supabase user_settings calls still present.");
if (!ci.includes("API_BASE_URL")) stop("CI: API_BASE_URL not available.");
// Deliberately: supabase is still used in ChatInfo for other tables (nicknames, mutes, quick reactions). Do NOT fail on that.

// ============================================================================
// Write
// ============================================================================
console.log("NotificationSettings.jsx: delta " + (ns.length - nsOrig.length) + " chars");
console.log("ChatInfo.jsx:           delta " + (ci.length - ciOrig.length) + " chars");
console.log("");
console.log("Changes:");
console.log("  NotificationSettings.jsx:");
console.log("    - supabase import removed");
console.log("    - load: GET /api/user-settings (no /init fallback — GET creates row)");
console.log("    - update: PATCH with optimistic rollback on failure");
console.log("  ChatInfo.jsx:");
console.log("    - read receipts load: GET /api/user-settings");
console.log("    - read receipts toggle: PATCH with rollback");
console.log("    - supabase still used for nicknames/mutes/quick-reactions (not this patch's scope)");

if (DRY) { console.log("\nDRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(NS, ns, "utf8");
fs.writeFileSync(CI, ci, "utf8");
console.log("\nWritten: " + NS);
console.log("Written: " + CI);
