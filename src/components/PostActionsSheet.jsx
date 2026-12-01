import { useState } from "react"
import PostInsights from "./PostInsights"
import { BellOff, X, Pencil, Users, Trash2, Flag, EyeOff, Link2, Bookmark , Clock , UserMinus , BarChart2 } from "lucide-react"
import { supabase } from "../lib/supabase"
import { useAuth } from "../lib/auth"
import { tap } from "../lib/haptic"
import { API_BASE_URL } from '../lib/api';

const AUDIENCES = [
  { id: "public",  label: "Everyone" },
  { id: "matches", label: "Matches" },
  { id: "private", label: "Only me" },
]

export default function PostActionsSheet({ post, onClose, onDeleted, onUpdated, initialSaved = false, onSaved }) {
  const { session } = useAuth()
  const myId = session?.user?.id
  const [screen, setScreen] = useState("menu")
  const [insightsOpen, setInsightsOpen] = useState(false) // menu | edit | audience
  const [saved, setSaved] = useState(initialSaved)
  const [content, setContent] = useState(post.content || "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [reportSheetOpen, setReportSheetOpen] = useState(false)
  const [reportReason, setReportReason] = useState(null)
  const [reportDetails, setReportDetails] = useState("")

  const isMine = post.author_id === myId
  const isPersonal = post._source === "personal"

  async function deletePost() {
    if (!isPersonal) {
      setError("Delete is only available for personal posts right now.")
      return
    }
    if (!confirm("Delete this post permanently?")) return
    setBusy(true); setError("")
    const delRes = await fetch(`${API_BASE_URL}/api/posts/${post.id}`, { method: 'DELETE' }).then(r => r.json()).catch(e => ({ success: false, error: e.message }))
    const err = delRes.success ? null : { message: delRes.error || 'Delete failed' }
    setBusy(false)
    if (err) { setError(err.message); return }
    onDeleted?.(post.id)
    onClose?.()
  }

  async function saveEdit() {
    if (!isPersonal) { setError("Editing is only available for personal posts."); return }
    setBusy(true); setError("")
    const updRes = await fetch(`${API_BASE_URL}/api/posts/${post.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content.trim() || null })
    }).then(r => r.json()).catch(e => ({ success: false, error: e.message }))
    const err = updRes.success ? null : { message: updRes.error || 'Update failed' }
    setBusy(false)
    if (err) { setError(err.message); return }
    onUpdated?.({ ...post, content: content.trim() || null })
    onClose?.()
  }

  async function changeAudience(aud) {
    setBusy(true); setError("")
    const updRes = await fetch(`${API_BASE_URL}/api/posts/${post.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audience: aud })
    }).then(r => r.json()).catch(e => ({ success: false, error: e.message }))
    const err = updRes.success ? null : { message: updRes.error || 'Update failed' }
    setBusy(false)
    if (err) { setError(err.message); return }
    onUpdated?.({ ...post, audience: aud })
    onClose?.()
  }

  async function copyLink() {
    tap("light")
    const url = window.location.origin + "/feed"
    try { await navigator.clipboard.writeText(url); alert("Link copied!") } catch {}
  }

  async function savePost() {
    if (!myId || busy) return
    tap("light")
    setBusy(true); setError("")
    if (saved) {
      const saveRes = await fetch(`${API_BASE_URL}/api/post-saves`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'unsave', post_id: post.id, post_type: post._source })
      }).then(r => r.json()).catch(e => ({ success: false, error: e.message }))
      const err = saveRes.success ? null : { message: saveRes.error || 'Unsave failed' }
      setBusy(false)
      if (err) { setError(err.message); return }
      setSaved(false)
      onSaved?.(false, post)
      onClose?.()
    } else {
      const saveRes = await fetch(`${API_BASE_URL}/api/post-saves`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'save', post_id: post.id, post_type: post._source })
      }).then(r => r.json()).catch(e => ({ success: false, error: e.message }))
      const err = saveRes.success ? null : { message: saveRes.error || 'Save failed' }
      setBusy(false)
      if (err && !err.message.includes("duplicate")) { setError(err.message); return }
      setSaved(true)
      onSaved?.(true, post)
      onClose?.()
    }
  }

  async function muteUser() {
    if (!post.author_id || busy) return
    tap("light")
    setBusy(true)
    const { error: insErr } = await supabase
      .from("user_mutes")
      .upsert(
        { muter_id: myId, muted_id: post.author_id },
        { onConflict: "muter_id,muted_id" }
      )
    setBusy(false)
    if (insErr) { setError(insErr.message); return }
    onDeleted?.(post.id)
    onClose?.()
  }

  async function snoozeAuthor() {
    if (!post.author_id || busy) return
    tap("light")
    setBusy(true)
    const until = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
    const { error: insErr } = await supabase
      .from("post_snoozes")
      .upsert(
        { user_id: myId, snoozed_user_id: post.author_id, until_at: until },
        { onConflict: "user_id,snoozed_user_id" }
      )
    setBusy(false)
    if (insErr) { setError(insErr.message); return }
    onDeleted?.(post.id)
    onClose?.()
  }

  async function unfollowAuthor() {
    if (!post.author_id || busy) return
    if (!confirm("Unfollow this person? You'll stop seeing their posts.")) return
    tap("light")
    setBusy(true)
    const { error: delErr } = await supabase
      .from("follows")
      .delete()
      .eq("follower_id", myId)
      .eq("following_id", post.author_id)
    setBusy(false)
    if (delErr) { setError(delErr.message); return }
    onDeleted?.(post.id)
    onClose?.()
  }

  async function hidePost() {
    if (!myId) return
    if (!confirm("Hide this post? You won't see it again.")) return
    setBusy(true); setError("")
    const hideRes = await fetch(`${API_BASE_URL}/api/post-hides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ post_id: post.id, post_type: post._source })
    }).then(r => r.json()).catch(e => ({ success: false, error: e.message }))
    const err = hideRes.success ? null : { message: hideRes.error || 'Hide failed' }
    setBusy(false)
    if (err && !err.message.includes("duplicate")) { setError(err.message); return }
    onDeleted?.(post.id)
    onClose?.()
  }

  async function submitReport() {
    if (!myId || !reportReason) return
    setBusy(true); setError("")
    const repRes = await fetch(`${API_BASE_URL}/api/post-reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ post_id: post.id, post_type: post._source, reason: reportReason })
    }).then(r => r.json()).catch(e => ({ success: false, error: e.message }))
    const err = repRes.success ? null : { message: repRes.error || 'Report failed' }
    setBusy(false)
    if (err) { setError(err.message); return }
    onClose?.()
    alert("Thanks — we'll review this post.")
  }

  return (
      <>
      {insightsOpen && <PostInsights post={post} onClose={() => setInsightsOpen(false)} />}
      return (
    <div className="fixed inset-0 z-[400] flex items-end" onClick={onClose}>
      <div className="absolute inset-0 bg-black/60" />
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-[480px] mx-auto bg-[#0B0B14] rounded-t-[24px] border-t border-white/10 p-5"
        style={{ paddingBottom: "max(20px, var(--safe-bottom, 8px))" }}
      >
        <div className="w-10 h-1 rounded-full bg-white/20 mx-auto mb-4" />

        {screen === "menu" && (
          <>
            <h3 className="text-cream font-extrabold text-[17px] mb-4">Post options</h3>
            <div className="flex flex-col gap-2">
              {isMine && isPersonal && (
                <button
                  onClick={() => setInsightsOpen(true)}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-white/[0.04] border border-white/8 text-left"
                >
                  <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 grid place-items-center">
                    <BarChart2 size={17} className="text-purple-300" />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">View insights</p>
                    <p className="text-muted text-[12px]">See reach and engagement</p>
                  </div>
                </button>
              )}

              {isMine && isPersonal && (
                <button
                  onClick={() => setScreen("edit")}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-white/[0.04] border border-white/8 text-left"
                >
                  <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 grid place-items-center">
                    <Pencil size={17} className="text-purple-300" />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">Edit post</p>
                    <p className="text-muted text-[12px]">Change the text</p>
                  </div>
                </button>
              )}

              {isMine && isPersonal && (
                <button
                  onClick={() => setScreen("audience")}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-white/[0.04] border border-white/8 text-left"
                >
                  <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 grid place-items-center">
                    <Users size={17} className="text-purple-300" />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">Change audience</p>
                    <p className="text-muted text-[12px] capitalize">{post.audience || "public"}</p>
                  </div>
                </button>
              )}

              <button
                onClick={copyLink}
                className="flex items-center gap-3 p-4 rounded-2xl bg-white/[0.04] border border-white/8 text-left"
              >
                <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 grid place-items-center">
                  <Link2 size={17} className="text-purple-300" />
                </div>
                <div className="flex-1">
                  <p className="text-cream font-semibold text-[14.5px]">Copy link</p>
                </div>
              </button>

              {!isMine && (
                <button
                  onClick={savePost}
                  disabled={busy}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-white/[0.04] border border-white/8 text-left disabled:opacity-50"
                >
                  <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 grid place-items-center">
                    <Bookmark
                      size={17}
                      className="text-purple-300"
                      fill={saved ? "#C084FC" : "none"}
                    />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">{saved ? "Unsave post" : "Save post"}</p>
                  </div>
                </button>
              )}

              {!isMine && (
                <button
                  onClick={hidePost}
                  disabled={busy}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-white/[0.04] border border-white/8 text-left disabled:opacity-50"
                >
                  <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 grid place-items-center">
                    <EyeOff size={17} className="text-purple-300" />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">Hide post</p>
                  </div>
                </button>
              )}

              {!isMine && post.author_id && (
                <button
                  onClick={snoozeAuthor}
                  disabled={busy}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-white/[0.04] border border-white/8 text-left disabled:opacity-50"
                >
                  <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 grid place-items-center">
                    <Clock size={17} className="text-purple-300" />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">Snooze for 30 days</p>
                    <p className="text-muted text-[12px]">Stop seeing posts from this person</p>
                  </div>
                </button>
              )}

              {!isMine && post.author_id && (
                <button
                  onClick={muteUser}
                  disabled={busy}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-white/[0.04] border border-white/8 text-left disabled:opacity-50"
                >
                  <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 grid place-items-center">
                    <BellOff size={17} className="text-purple-300" />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">Mute this user</p>
                    <p className="text-muted text-[12px]">Hide their posts without unfollowing</p>
                  </div>
                </button>
              )}

              {!isMine && post.author_id && (
                <button
                  onClick={unfollowAuthor}
                  disabled={busy}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-white/[0.04] border border-white/8 text-left disabled:opacity-50"
                >
                  <div className="w-10 h-10 rounded-xl bg-purple-600/20 border border-purple-500/30 grid place-items-center">
                    <UserMinus size={17} className="text-purple-300" />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">Unfollow</p>
                    <p className="text-muted text-[12px]">Stop seeing their posts</p>
                  </div>
                </button>
              )}

              {!isMine && (
                <button
                  onClick={() => setReportSheetOpen(true)}
                  disabled={busy}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-red-500/8 border border-red-500/25 text-left disabled:opacity-50"
                >
                  <div className="w-10 h-10 rounded-xl bg-red-500/20 border border-red-500/40 grid place-items-center">
                    <Flag size={17} className="text-red-400" />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">Report post</p>
                  </div>
                </button>
              )}

              {isMine && (
                <button
                  onClick={deletePost}
                  disabled={busy}
                  className="flex items-center gap-3 p-4 rounded-2xl bg-red-500/8 border border-red-500/25 text-left disabled:opacity-50"
                >
                  <div className="w-10 h-10 rounded-xl bg-red-500/20 border border-red-500/40 grid place-items-center">
                    <Trash2 size={17} className="text-red-400" />
                  </div>
                  <div className="flex-1">
                    <p className="text-cream font-semibold text-[14.5px]">Delete post</p>
                    <p className="text-muted text-[12px]">Remove permanently</p>
                  </div>
                </button>
              )}

              <button
                onClick={onClose}
                className="w-full h-11 mt-2 text-muted font-semibold text-[13.5px]"
              >
                Cancel
              </button>
            </div>

            {error && <p className="text-red-400 text-[12.5px] mt-3 text-center">{error}</p>}
          </>
        )}

        {screen === "edit" && (
          <>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-cream font-extrabold text-[17px]">Edit post</h3>
              <button onClick={() => setScreen("menu")} className="w-9 h-9 rounded-full grid place-items-center text-muted" aria-label="Back">
                <X size={18} />
              </button>
            </div>
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value.slice(0, 1000))}
              placeholder="Write something…"
              rows={5}
              autoFocus
              className="w-full bg-elevated border border-white/8 rounded-2xl px-4 py-3 text-cream text-[14.5px] placeholder:text-subtle focus:outline-none focus:border-purple-500 resize-none mb-3"
            />
            {error && <p className="text-red-400 text-[12.5px] mb-3">{error}</p>}
            <button
              onClick={saveEdit}
              disabled={busy}
              className="w-full h-12 rounded-full text-white font-bold text-[14.5px] disabled:opacity-40"
              style={{ background: "linear-gradient(135deg, #EC4899 0%, #A855F7 100%)" }}
            >
              {busy ? "Saving…" : "Save changes"}
            </button>
          </>
        )}

        {screen === "audience" && (
          <>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-cream font-extrabold text-[17px]">Change audience</h3>
              <button onClick={() => setScreen("menu")} className="w-9 h-9 rounded-full grid place-items-center text-muted" aria-label="Back">
                <X size={18} />
              </button>
            </div>
            <div className="flex flex-col gap-2">
              {AUDIENCES.map((a) => (
                <button
                  key={a.id}
                  onClick={() => changeAudience(a.id)}
                  disabled={busy}
                  className="flex items-center justify-between p-4 rounded-2xl disabled:opacity-50"
                  style={{
                    background: (post.audience || "public") === a.id ? "rgba(168,85,247,0.12)" : "rgba(255,255,255,0.03)",
                    border: (post.audience || "public") === a.id ? "1px solid rgba(168,85,247,0.5)" : "1px solid rgba(255,255,255,0.06)",
                  }}
                >
                  <span className="text-cream font-semibold text-[14px]">{a.label}</span>
                  {(post.audience || "public") === a.id && <span className="text-purple-400">✓</span>}
                </button>
              ))}
            </div>
            {error && <p className="text-red-400 text-[12.5px] mt-3 text-center">{error}</p>}
          </>
        )}

        {reportSheetOpen && (
          <>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-cream font-extrabold text-[16px]">Why are you reporting?</h3>
              <button onClick={() => setReportSheetOpen(false)} className="w-9 h-9 rounded-full grid place-items-center text-muted" aria-label="Close">
                <X size={18} />
              </button>
            </div>
            <div className="flex flex-col gap-1.5 mb-4">
              {["Nudity or sexual content","Violence or dangerous content","Harassment or bullying","Hate speech","Spam or misleading","Something else"].map((r) => (
                <button
                  key={r}
                  onClick={() => setReportReason(r)}
                  className="flex items-center gap-3 p-3 rounded-2xl border text-left"
                  style={{
                    background: reportReason === r ? "rgba(168,85,247,0.12)" : "rgba(255,255,255,0.03)",
                    borderColor: reportReason === r ? "rgba(168,85,247,0.5)" : "rgba(255,255,255,0.06)",
                  }}
                >
                  <span className="w-5 h-5 rounded-full border-2 shrink-0 grid place-items-center" style={{ borderColor: reportReason === r ? "#A855F7" : "rgba(255,255,255,0.2)" }}>
                    {reportReason === r && <span className="w-2.5 h-2.5 rounded-full bg-purple-500" />}
                  </span>
                  <span className="text-cream text-[13.5px] font-medium">{r}</span>
                </button>
              ))}
            </div>
            <textarea
              value={reportDetails}
              onChange={(e) => setReportDetails(e.target.value.slice(0, 300))}
              placeholder="Add details (optional)…"
              rows={2}
              className="w-full bg-elevated border border-white/8 rounded-2xl px-4 py-3 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500 resize-none mb-3"
            />
            {error && <p className="text-red-400 text-[12.5px] mb-3">{error}</p>}
            <button
              onClick={submitReport}
              disabled={!reportReason || busy}
              className="w-full h-12 rounded-full bg-red-500/90 text-white font-bold text-[14.5px] disabled:opacity-40"
            >
              {busy ? "Submitting…" : "Submit report"}
            </button>
          </>
        )}
      </div>
    </div>
      </>
    )
  }
