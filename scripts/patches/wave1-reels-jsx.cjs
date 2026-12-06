"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const FILE = path.resolve(__dirname, "../../src/screens/Reels.jsx");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}

const orig = fs.readFileSync(FILE, "utf8");
let out = orig;

// ── 0. Preconditions ────────────────────────────────────────────────────────
if (/^\s*import\s*\{[^}]*\bsupabase\b/m.test(out)) stop("supabase import still present.");
if (count(out, "const rows = []; // BFF migrated") < 2) stop("expected at least 2 BFF-migrated stubs.");

// ── 1. Add API_BASE_URL import if missing (real import line, not usage) ──
const HAS_API_IMPORT = /^\s*import\s*\{[^}]*\bAPI_BASE_URL\b[^}]*\}\s*from/m.test(out);
if (!HAS_API_IMPORT) {
  const FOLLOW_BTN = 'import FollowButton from "../components/FollowButton"';
  requireUnique(out, "FollowButton import", FOLLOW_BTN);
  out = out.replace(FOLLOW_BTN, FOLLOW_BTN + '\nimport { API_BASE_URL } from "../lib/api"');
  console.log("  + API_BASE_URL import added (file used it without importing)");
} else {
  console.log("  ~ API_BASE_URL already imported");
}

// ── 2. Replace the load() callback ─────────────────────────────────────────
const LOAD_START = "const load = useCallback(async () => {";
const LOAD_END   = "}, [myId, feedTab])";
requireUnique(out, "load callback start", LOAD_START);
requireUnique(out, "load callback end",   LOAD_END);
{
  const s = out.indexOf(LOAD_START);
  const e = out.indexOf(LOAD_END, s) + LOAD_END.length;
  const old = out.slice(s, e);
  if (!old.includes("const rows = []; // BFF migrated")) stop("load callback does not contain BFF stub.");
  if (old.length > 4500) stop("load callback is " + old.length + " chars; expected under 4500.");

  const NEW_LOAD = `const load = useCallback(async () => {
    if (!myId) return
    setLoading(true)
    try {
      const res = await fetch(\`\${API_BASE_URL}/api/reels/feed?tab=\${feedTab}&limit=15\`)
      const j = await res.json().catch(() => null)
      if (!res.ok || !j || !j.success) throw new Error((j && j.error) || "HTTP " + res.status)

      const profMap = new Map(Object.entries(j.profiles || {}))
      const photoMap = new Map(Object.entries(j.photos || {}))

      setReels(j.reels || [])
      setProfiles(profMap)
      setPhotos(photoMap)
      setLikes(new Set(j.likes || []))
      setLikeCounts(new Map(Object.entries(j.likeCounts || {})))
      setCommentCounts(new Map(Object.entries(j.commentCounts || {})))
      setViewCounts(new Map(Object.entries(j.viewCounts || {})))
      setSavedIds(new Set(Object.keys(j.saves || {})))
      setHiddenIds(new Set(j.hides || []))
      setMatchSet(new Set(j.matches || []))
      setFollowingIds(new Set(j.follows || []))
      setMutedIds(new Set(j.mutes || []))
      setRemixOriginals(new Map(Object.entries(j.remixOrigs || {})))
      setCursor(j.cursor || null)
      setHasMore(!!j.hasMore)
      setCurrentIdx(0)
    } catch (e) {
      console.warn("[reels] load failed: " + String((e && e.message) || e).slice(0, 120))
      setReels([])
      setHasMore(false)
    } finally {
      setLoading(false)
    }
  }, [myId, feedTab])`;

  out = out.slice(0, s) + NEW_LOAD + out.slice(e);
  console.log("  + load() replaced with GET /api/reels/feed");
}

// ── 3. Replace the loadMore() callback ─────────────────────────────────────
const LM_START = "const loadMore = useCallback(async () => {";
const LM_END   = "}, [myId, hasMore, cursor, hiddenIds, matchSet])";
requireUnique(out, "loadMore callback start", LM_START);
requireUnique(out, "loadMore callback end",   LM_END);
{
  const s = out.indexOf(LM_START);
  const e = out.indexOf(LM_END, s) + LM_END.length;
  const old = out.slice(s, e);
  if (!old.includes("const rows = []; // BFF migrated")) stop("loadMore does not contain BFF stub.");
  if (old.length > 4500) stop("loadMore is " + old.length + " chars; expected under 4500.");

  const NEW_LM = `const loadMore = useCallback(async () => {
    if (!myId || loadingMoreRef.current || !hasMore || !cursor) return
    loadingMoreRef.current = true
    setLoadingMore(true)
    try {
      const params = new URLSearchParams({ tab: feedTab, limit: "15", cursor })
      const res = await fetch(\`\${API_BASE_URL}/api/reels/feed?\${params}\`)
      const j = await res.json().catch(() => null)
      if (!res.ok || !j || !j.success) throw new Error((j && j.error) || "HTTP " + res.status)

      const incoming = j.reels || []
      setReels((prev) => {
        const seen = new Set(prev.map((r) => String(r.id)))
        return [...prev, ...incoming.filter((r) => !seen.has(String(r.id)))]
      })
      setProfiles((prev) => {
        const next = new Map(prev)
        Object.entries(j.profiles || {}).forEach(([k, v]) => next.set(k, v))
        return next
      })
      setPhotos((prev) => {
        const next = new Map(prev)
        Object.entries(j.photos || {}).forEach(([k, v]) => { if (!next.has(k)) next.set(k, v) })
        return next
      })
      setLikes((prev) => new Set([...prev, ...(j.likes || [])]))
      setLikeCounts((prev) => {
        const next = new Map(prev)
        Object.entries(j.likeCounts || {}).forEach(([k, v]) => next.set(k, v))
        return next
      })
      setCommentCounts((prev) => {
        const next = new Map(prev)
        Object.entries(j.commentCounts || {}).forEach(([k, v]) => next.set(k, v))
        return next
      })
      setViewCounts((prev) => {
        const next = new Map(prev)
        Object.entries(j.viewCounts || {}).forEach(([k, v]) => next.set(k, v))
        return next
      })
      setSavedIds((prev) => new Set([...prev, ...Object.keys(j.saves || {})]))
      setRemixOriginals((prev) => {
        const next = new Map(prev)
        Object.entries(j.remixOrigs || {}).forEach(([k, v]) => next.set(k, v))
        return next
      })
      setCursor(j.cursor || null)
      setHasMore(!!j.hasMore)
    } catch (e) {
      console.warn("[reels] loadMore failed: " + String((e && e.message) || e).slice(0, 120))
    } finally {
      setLoadingMore(false)
      loadingMoreRef.current = false
    }
  }, [myId, feedTab, hasMore, cursor])`;

  out = out.slice(0, s) + NEW_LM + out.slice(e);
  console.log("  + loadMore() replaced with GET /api/reels/feed?cursor=...");
}

// ── 4. Remove duplicate load() effect + duplicate online/offline effect ──
{
  const LOAD_EFFECT = "useEffect(() => { load() }, [load])";
  const n = count(out, LOAD_EFFECT);
  if (n === 2) {
    const first = out.indexOf(LOAD_EFFECT);
    const second = out.indexOf(LOAD_EFFECT, first + LOAD_EFFECT.length);
    const ls = out.lastIndexOf("\n", second) + 1;
    let le = out.indexOf("\n", second); le = le === -1 ? out.length : le + 1;
    out = out.slice(0, ls) + out.slice(le);
    console.log("  + duplicate load() effect removed");
  } else if (n === 1) {
    console.log("  ~ only one load() effect present");
  } else {
    stop("load() effect found " + n + " times.");
  }
  const ONLINE = "// Online/offline tracking";
  if (count(out, ONLINE) === 2) {
    const first = out.indexOf(ONLINE);
    const second = out.indexOf(ONLINE, first + ONLINE.length);
    const ls = out.lastIndexOf("\n", second) + 1;
    const ei = out.indexOf("}, [])", second);
    if (ei === -1) stop("end of duplicate online effect not found.");
    let le = out.indexOf("\n", ei); le = le === -1 ? out.length : le + 1;
    const block = out.slice(ls, le);
    if (!block.includes('addEventListener("online"') || block.length > 600) stop("duplicate online block not as expected (" + block.length + " chars).");
    out = out.slice(0, ls) + out.slice(le);
    console.log("  + duplicate online/offline effect removed");
  }
}

// ── 5. Remove stale userId from view action call ────────────────────────────
const OLD_VIEW = "body: JSON.stringify({ action: 'view', reelId, userId: myId })";
const NEW_VIEW = "body: JSON.stringify({ action: 'view', reelId: reel.id })";
if (count(out, OLD_VIEW) === 1) {
  out = out.replace(OLD_VIEW, NEW_VIEW);
  console.log("  + stale userId removed from view action");
} else if (count(out, "action: 'view'") > 0) {
  console.log("  ~ view action userId already cleaned or format differs; skipping");
}

// ── 6. Update loadMore dep array (cursor changed, hiddenIds moved server-side) ──
// Already baked into NEW_LM above; just verify.
if (!out.includes("}, [myId, feedTab, hasMore, cursor])")) {
  stop("loadMore dep array was not updated.");
}

// ── Invariants ───────────────────────────────────────────────────────────────
if (/\bsupabase\b/.test(out)) stop("supabase still referenced in Reels.jsx.");
if (count(out, "const rows = []; // BFF migrated") !== 0) stop("BFF stubs still present.");
if (count(out, "/api/reels/feed") < 2) stop("expected at least 2 /api/reels/feed calls (load + loadMore).");
if (!out.includes("API_BASE_URL")) stop("API_BASE_URL missing.");
if (count(out, "useEffect(() => { load() }, [load])") !== 1) stop("load() effect count is not exactly 1 after dedup.");
if (count(out, "action: 'view', reelId, userId: myId") !== 0) stop("stale userId still in view action.");
if (count(out, "action: 'view', reelId: reel.id") !== 1) stop("view action was not rewritten exactly once.");

console.log("\nDeltas:");
console.log("  Reels.jsx: " + (out.length - orig.length) + " chars");
if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(FILE, out, "utf8");
console.log("Written: " + FILE);
