"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const ROOT = path.resolve(__dirname, "../..");
const W = path.join(ROOT, "backend/_worker.js");
const PV = path.join(ROOT, "src/components/PhotoViewer.jsx");
const ROUTES = path.join(__dirname, "wave1-photo-tags-routes.txt");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function requireUnique(s, label, n) {
  const c = count(s, n);
  if (c !== 1) stop(label + " found " + c + " times; expected exactly 1. Nothing written.");
}

// ============================================================================
// WORKER: replace the insecure DELETE route 28 with 4 new routes
// ============================================================================
const wOrig = fs.readFileSync(W, "utf8");
const routesBlock = fs.readFileSync(ROUTES, "utf8");

const R28_START = "// 28. DELETE /api/photo-tags?taggerId=X&taggedId=Y";
requireUnique(wOrig, "route 28 start", R28_START);
// Find the end: scan from R28_START forward and find the matching closing brace of its if block.
// Easier: it's one if-block that returns inside; the next route begins with "      //" at the same indent.
const rs = wOrig.indexOf(R28_START);
// Find the next "      // " line that starts a new route (6-space indent + //).
const after = wOrig.indexOf("\n      // ", rs + R28_START.length);
if (after === -1) stop("could not find end of route 28.");
const re = after + 1; // keep the newline before the next route

const r28 = wOrig.slice(rs, re);
if (!r28.includes('url.searchParams.get("taggerId")')) stop("route 28 doesn't look like the insecure DELETE version.");
if (r28.length > 1500) stop("route 28 is " + r28.length + " chars, expected under 1500.");

if (count(wOrig, '/api/photo-tags" && request.method === "POST"') !== 0) stop("POST /api/photo-tags already exists.");
if (count(wOrig, '/api/photo-tags" && request.method === "GET"') !== 0) stop("GET /api/photo-tags already exists.");

const w = wOrig.slice(0, rs) + routesBlock + wOrig.slice(re);

if (count(w, '/api/photo-tags" && request.method === "GET"') !== 1) stop("worker: GET route missing after patch.");
if (count(w, '/api/photo-tags" && request.method === "POST"') !== 1) stop("worker: POST route missing after patch.");
if (count(w, '"/api/photo-tags/"') + count(w, '"/api/photo-tags/".length') < 2) stop("worker: DELETE/PATCH :id routes missing after patch.");
if (w.includes('url.searchParams.get("taggerId")')) stop("worker: old insecure DELETE still present.");

// ============================================================================
// FRONTEND: rewrite PhotoViewer.jsx (full replacement — small file, big change)
// ============================================================================
const pvOrig = fs.readFileSync(PV, "utf8");
if (!pvOrig.includes('from "../lib/supabase"')) stop("PhotoViewer: expected supabase import not found.");
if (!pvOrig.includes("handleSaveTags")) stop("PhotoViewer: expected handleSaveTags function not found.");

const NEW_PV = `import { useEffect, useState } from "react"
import { Tag, Share2 } from "lucide-react"
import { photoUrl } from "../lib/photo"
import { tap } from "../lib/haptic"
import { API_BASE_URL } from "../lib/api"
import TagPicker from "./TagPicker"

export default function PhotoViewer({ photo, currentUserId, onClose }) {
  const [tags, setTags] = useState([])
  const [tagPickerOpen, setTagPickerOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  const isOwner = currentUserId && photo?.user_id === currentUserId
  const myTag = tags.find((t) => t.tagged_user_id === currentUserId)

  async function loadTags() {
    if (!photo?.id) return
    try {
      const res = await fetch(\`\${API_BASE_URL}/api/photo-tags?photo_id=\${encodeURIComponent(photo.id)}\`)
      const j = await res.json().catch(() => null)
      if (res.ok && j && j.success) setTags(j.tags || [])
    } catch (e) {
      console.warn("[photo-viewer] load tags failed: " + String((e && e.message) || e).slice(0, 120))
    }
  }

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      if (!photo?.id) return
      if (!cancelled) await loadTags()
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photo?.id])

  async function handleSaveTags(selectedUsers) {
    if (!photo?.id || !currentUserId || busy) return
    setBusy(true); setError("")
    try {
      // Remove tags the user cleared
      const currentIds = new Set(tags.map((t) => t.tagged_user_id))
      const nextIds = new Set(selectedUsers.map((u) => u.id))
      const toRemove = tags.filter((t) => !nextIds.has(t.tagged_user_id) && (t.tagger_id === currentUserId || isOwner))
      for (const t of toRemove) {
        await fetch(\`\${API_BASE_URL}/api/photo-tags/\${encodeURIComponent(t.id)}\`, { method: "DELETE" }).catch(() => {})
      }
      // Add new tags (server decides status + writes notifications)
      const toAdd = selectedUsers.filter((u) => !currentIds.has(u.id) && u.id !== currentUserId)
      if (toAdd.length > 0) {
        const res = await fetch(\`\${API_BASE_URL}/api/photo-tags\`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ photo_id: photo.id, tagged_user_ids: toAdd.map((u) => u.id) }),
        })
        const j = await res.json().catch(() => null)
        if (!res.ok || !j || !j.success) throw new Error((j && j.error) || "HTTP " + res.status)
      }
      await loadTags()
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setBusy(false)
      setTagPickerOpen(false)
    }
  }

  async function removeMyTag() {
    if (!myTag || busy) return
    setBusy(true); setError("")
    try {
      const res = await fetch(\`\${API_BASE_URL}/api/photo-tags/\${encodeURIComponent(myTag.id)}\`, { method: "DELETE" })
      const j = await res.json().catch(() => null)
      if (!res.ok || !j || !j.success) throw new Error((j && j.error) || "HTTP " + res.status)
      setTags((cur) => cur.filter((t) => t.id !== myTag.id))
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  async function approveMyTag() {
    if (!myTag || busy || myTag.status !== "pending") return
    setBusy(true); setError("")
    try {
      const res = await fetch(\`\${API_BASE_URL}/api/photo-tags/\${encodeURIComponent(myTag.id)}\`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "approved" }),
      })
      const j = await res.json().catch(() => null)
      if (!res.ok || !j || !j.success) throw new Error((j && j.error) || "HTTP " + res.status)
      setTags((cur) => cur.map((t) => t.id === myTag.id ? { ...t, status: "approved" } : t))
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  if (!photo) return null

  const visibleTags = tags.filter((t) => t.status === "approved" || t.tagged_user_id === currentUserId || t.tagger_id === currentUserId || isOwner)

  return (
    <div
      className="fixed inset-0 z-[500] bg-black flex items-center justify-center"
      onClick={onClose}
    >
      <button
        className="absolute top-4 right-4 w-10 h-10 rounded-full grid place-items-center bg-white/15 text-white z-10"
        onClick={onClose}
        aria-label="Close"
      >
        ✕
      </button>

      <img
        src={photoUrl(photo.bucket, photo.storage_path)}
        alt=""
        className="w-full h-full object-contain"
        onClick={(e) => e.stopPropagation()}
      />

      {visibleTags.length > 0 && (
        <div
          className="absolute left-0 right-0 px-4 flex flex-wrap gap-1.5 justify-center"
          style={{ bottom: 88 }}
          onClick={(e) => e.stopPropagation()}
        >
          {visibleTags.map((t) => (
            <span
              key={t.id}
              className={"px-2.5 py-1 rounded-full text-[12px] font-semibold " + (t.status === "pending" ? "bg-amber-500/20 border border-amber-500/40 text-amber-200" : "bg-white/15 text-white")}
            >
              {t.profile?.display_name || t.profile?.username || "Tagged"}
              {t.status === "pending" ? " · pending" : ""}
            </span>
          ))}
        </div>
      )}

      <div
        className="absolute bottom-0 left-0 right-0 p-4 flex items-center gap-2 justify-center flex-wrap"
        style={{ paddingBottom: "max(20px, var(--safe-bottom, 8px))" }}
        onClick={(e) => e.stopPropagation()}
      >
        {isOwner && (
          <button
            onClick={() => { tap("light"); setTagPickerOpen(true) }}
            disabled={busy}
            className="h-10 px-4 rounded-full bg-white/15 text-white text-[13px] font-bold flex items-center gap-1.5 active:scale-[0.98] transition-transform disabled:opacity-50"
          >
            <Tag size={14} /> Tag people
          </button>
        )}
        <button
          onClick={async () => {
            tap("light")
            const url = photoUrl(photo?.bucket, photo?.storage_path)
            try {
              if (navigator.share) await navigator.share({ title: "Photo on Nakubonye", url })
              else { await navigator.clipboard.writeText(url); alert("Link copied") }
            } catch {}
          }}
          className="h-10 px-4 rounded-full bg-white/15 text-white text-[13px] font-bold flex items-center gap-1.5 active:scale-[0.98] transition-transform"
        >
          <Share2 size={14} /> Share
        </button>

        {!isOwner && myTag && myTag.status === "pending" && (
          <button
            onClick={approveMyTag}
            disabled={busy}
            className="h-10 px-4 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 text-[13px] font-bold active:scale-[0.98] transition-transform disabled:opacity-50"
          >
            Approve
          </button>
        )}
        {!isOwner && myTag && (
          <button
            onClick={removeMyTag}
            disabled={busy}
            className="h-10 px-4 rounded-full bg-red-500/20 border border-red-500/40 text-red-200 text-[13px] font-bold active:scale-[0.98] transition-transform disabled:opacity-50"
          >
            Remove my tag
          </button>
        )}
      </div>

      {error && (
        <p
          className="absolute top-16 left-4 right-4 text-center text-red-300 text-[12.5px] bg-red-500/10 border border-red-500/30 rounded-xl px-3 py-2"
          onClick={(e) => e.stopPropagation()}
        >
          {error}
        </p>
      )}

      {tagPickerOpen && (
        <TagPicker
          initial={tags.map((t) => t.profile).filter(Boolean)}
          onClose={() => setTagPickerOpen(false)}
          onSave={handleSaveTags}
        />
      )}
    </div>
  )
}
`;

if (/\bsupabase\b/.test(NEW_PV)) stop("new PhotoViewer still references supabase.");
if (!NEW_PV.includes("API_BASE_URL")) stop("new PhotoViewer missing API_BASE_URL.");
if (count(NEW_PV, "/api/photo-tags") < 4) stop("new PhotoViewer doesn't use all 4 routes.");

console.log("Worker:        delta " + (w.length - wOrig.length) + " chars (route 28 replaced with 4 routes)");
console.log("PhotoViewer:   delta " + (NEW_PV.length - pvOrig.length) + " chars (full rewrite via BFF)");
console.log("");
console.log("Changes:");
console.log("  Worker:");
console.log("    - REMOVED insecure DELETE /api/photo-tags?taggerId&taggedId (any user could untag anyone)");
console.log("    - ADDED  GET    /api/photo-tags?photo_id=…      list tags (pending visible only to tagger/tagged/owner)");
console.log("    - ADDED  POST   /api/photo-tags                 add tags (server reads tag_review_enabled, enforces blocks)");
console.log("    - ADDED  DELETE /api/photo-tags/:id             only tagger/tagged/owner");
console.log("    - ADDED  PATCH  /api/photo-tags/:id             tagged user approves pending tag");
console.log("  PhotoViewer.jsx:");
console.log("    - Full rewrite onto the 4 BFF routes (was: direct supabase + user_settings + notifications inserts)");
console.log("    - New UI: pending tags shown in amber + 'Approve' button for the tagged user");

if (DRY) { console.log("\nDRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, w, "utf8");
fs.writeFileSync(PV, NEW_PV, "utf8");
console.log("\nWritten: " + W);
console.log("Written: " + PV);
