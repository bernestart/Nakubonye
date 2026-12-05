import { useEffect, useState } from "react"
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
      const res = await fetch(`${API_BASE_URL}/api/photo-tags?photo_id=${encodeURIComponent(photo.id)}`)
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
        await fetch(`${API_BASE_URL}/api/photo-tags/${encodeURIComponent(t.id)}`, { method: "DELETE" }).catch(() => {})
      }
      // Add new tags (server decides status + writes notifications)
      const toAdd = selectedUsers.filter((u) => !currentIds.has(u.id) && u.id !== currentUserId)
      if (toAdd.length > 0) {
        const res = await fetch(`${API_BASE_URL}/api/photo-tags`, {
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
      const res = await fetch(`${API_BASE_URL}/api/photo-tags/${encodeURIComponent(myTag.id)}`, { method: "DELETE" })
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
      const res = await fetch(`${API_BASE_URL}/api/photo-tags/${encodeURIComponent(myTag.id)}`, {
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
