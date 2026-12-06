"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const FILE = path.resolve(__dirname, "../../src/components/ReelComments.jsx");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }

const orig = fs.readFileSync(FILE, "utf8");

// Preconditions
if (!orig.includes('from "../lib/supabase"')) stop("supabase import not found.");
if (!orig.includes("loadBlockedIds")) stop("loadBlockedIds import not found.");
if (count(orig, "from:reel_comments") > 0) stop("unexpected from:reel_comments marker.");

const NEXT = `import { useCallback, useEffect, useRef, useState } from "react"
import { X, Send, Trash2, Heart, Pencil, CornerDownRight, Pin } from "lucide-react"
import VerifiedBadge from "./VerifiedBadge"
import { useAuth } from "../lib/auth"
import { publicPhotoUrl } from "../lib/photo"
import { tap } from "../lib/haptic"
import { API_BASE_URL } from "../lib/api"

export default function ReelComments({ reelId, onClose, onCountChange, initialCommentId = null }) {
  const { session } = useAuth()
  const myId = session?.user?.id

  // Root comments and pagination
  const [comments, setComments] = useState([])
  const [cursor, setCursor] = useState(null)
  const [asOf, setAsOf] = useState(null)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)

  // Per-comment reply expansion: Map<rootId, { rows, cursor, hasMore, loading }>
  const [replyState, setReplyState] = useState(new Map())

  // Reel meta
  const [reelOwnerId, setReelOwnerId] = useState(null)
  const [canComment, setCanComment] = useState(true)
  const [canCommentReason, setCanCommentReason] = useState("")

  // Profile / photo maps
  const [profiles, setProfiles] = useState(new Map())
  const [photos, setPhotos] = useState(new Map())

  // Input state
  const [text, setText] = useState("")
  const [mentionResults, setMentionResults] = useState([])
  const [mentionQuery, setMentionQuery] = useState(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [replyingTo, setReplyingTo] = useState(null)
  const [editingId, setEditingId] = useState(null)
  const [editText, setEditText] = useState("")
  const [pickerFor, setPickerFor] = useState(null)
  const listRef = useRef(null)
  const onCountChangeRef = useRef(onCountChange)
  useEffect(() => { onCountChangeRef.current = onCountChange }, [onCountChange])

  // Deep-link: scroll to + highlight the target comment
  useEffect(() => {
    if (!initialCommentId || loading) return
    const t = setTimeout(() => {
      const el = document.getElementById("comment-" + initialCommentId)
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" })
        el.classList.add("nk-comment-highlight")
        setTimeout(() => el.classList.remove("nk-comment-highlight"), 2400)
      }
    }, 350)
    return () => clearTimeout(t)
  }, [initialCommentId, loading, comments.length])

  // Merge author data from a list of comment rows into profile/photo maps
  const mergeAuthors = useCallback((rows) => {
    setProfiles((prev) => {
      const next = new Map(prev)
      for (const c of rows) {
        if (c.author && !next.has(c.user_id)) next.set(c.user_id, c.author)
      }
      return next
    })
    setPhotos((prev) => {
      const next = new Map(prev)
      for (const c of rows) {
        if (c.author_photo && !next.has(c.user_id)) next.set(c.user_id, c.author_photo)
      }
      return next
    })
  }, [])

  const load = useCallback(async () => {
    if (!reelId) return
    setLoading(true)
    try {
      const res = await fetch(
        \`\${API_BASE_URL}/api/reels/comments?reelId=\${reelId}&limit=20\`
      )
      const j = await res.json().catch(() => null)
      if (!res.ok || !j?.success) throw new Error(j?.error || "HTTP " + res.status)

      setReelOwnerId(j.reel_owner_id || null)
      setCanComment(!!j.can_comment)
      setCanCommentReason(j.can_comment_reason || "")
      setComments(j.comments || [])
      setCursor(j.cursor || null)
      setAsOf(j.as_of || null)
      setHasMore(!!j.has_more)
      setReplyState(new Map())
      mergeAuthors(j.comments || [])

      // Merge reply-preview authors too
      const allPreviews = (j.comments || []).flatMap((c) => c.reply_preview || [])
      mergeAuthors(allPreviews)

      onCountChangeRef.current?.((j.comments || []).length)
    } catch (e) {
      console.warn("[ReelComments] load failed:", String(e?.message || e).slice(0, 120))
    } finally {
      setLoading(false)
    }
  }, [reelId, mergeAuthors])

  const loadMore = useCallback(async () => {
    if (!reelId || !hasMore || !cursor || !asOf || loadingMore) return
    setLoadingMore(true)
    try {
      const params = new URLSearchParams({ reelId, limit: "20", cursor, as_of: asOf })
      const res = await fetch(\`\${API_BASE_URL}/api/reels/comments?\${params}\`)
      const j = await res.json().catch(() => null)
      if (!res.ok || !j?.success) throw new Error(j?.error || "HTTP " + res.status)

      setComments((prev) => {
        const seen = new Set(prev.map((c) => c.id))
        return [...prev, ...(j.comments || []).filter((c) => !seen.has(c.id))]
      })
      setCursor(j.cursor || null)
      setHasMore(!!j.has_more)
      mergeAuthors(j.comments || [])
      const allPreviews = (j.comments || []).flatMap((c) => c.reply_preview || [])
      mergeAuthors(allPreviews)
    } catch (e) {
      console.warn("[ReelComments] loadMore failed:", String(e?.message || e).slice(0, 120))
    } finally {
      setLoadingMore(false)
    }
  }, [reelId, hasMore, cursor, asOf, loadingMore, mergeAuthors])

  const loadReplies = useCallback(async (commentId) => {
    setReplyState((prev) => {
      const next = new Map(prev)
      const cur = next.get(commentId) || {}
      next.set(commentId, { ...cur, loading: true })
      return next
    })
    try {
      const existing = replyState.get(commentId)
      const params = new URLSearchParams({ commentId, limit: "20" })
      if (existing?.cursor) params.set("cursor", existing.cursor)
      const res = await fetch(\`\${API_BASE_URL}/api/reels/comments/replies?\${params}\`)
      const j = await res.json().catch(() => null)
      if (!res.ok || !j?.success) throw new Error(j?.error || "HTTP " + res.status)

      mergeAuthors(j.replies || [])
      setReplyState((prev) => {
        const next = new Map(prev)
        const cur = next.get(commentId) || {}
        const rows = cur.rows || []
        const seen = new Set(rows.map((r) => r.id))
        next.set(commentId, {
          rows: [...rows, ...(j.replies || []).filter((r) => !seen.has(r.id))],
          cursor: j.cursor || null,
          hasMore: !!j.has_more,
          loading: false,
        })
        return next
      })
    } catch (e) {
      console.warn("[ReelComments] loadReplies failed:", String(e?.message || e).slice(0, 120))
      setReplyState((prev) => {
        const next = new Map(prev)
        const cur = next.get(commentId) || {}
        next.set(commentId, { ...cur, loading: false })
        return next
      })
    }
  }, [replyState, mergeAuthors])

  useEffect(() => { load() }, [load])

  // @mention autocomplete
  useEffect(() => {
    if (!mentionQuery || mentionQuery.length < 1) { setMentionResults([]); return }
    const tid = setTimeout(async () => {
      try {
        const res = await fetch(
          \`\${API_BASE_URL}/api/profiles/mentions?q=\${encodeURIComponent(mentionQuery)}\`
        )
        const j = await res.json().catch(() => null)
        if (j?.success) setMentionResults(j.data || [])
      } catch {}
    }, 220)
    return () => clearTimeout(tid)
  }, [mentionQuery])

  function handleTextChange(e) {
    const val = e.target.value.slice(0, 500)
    setText(val)
    const m = val.match(/@([a-z0-9_]{0,20})$/i)
    if (m) { setMentionQuery(m[1]) } else { setMentionQuery(null); setMentionResults([]) }
  }

  async function submit() {
    if (!text.trim() || busy) return
    setBusy(true)
    try {
      const body = { action: "insert", reelId, content: text.trim() }
      if (replyingTo) body.replyToId = replyingTo.id
      const res = await fetch(\`\${API_BASE_URL}/api/reels/comments/action\`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const j = await res.json().catch(() => null)
      if (!res.ok || !j?.success) {
        if (j?.error === "COMMENTS_OFF") setCanComment(false), setCanCommentReason("Comments are turned off")
        else if (j?.error === "COMMENT_NOT_ALLOWED") setCanComment(false), setCanCommentReason("You can't comment here")
        return
      }
      setText("")
      setReplyingTo(null)
      setMentionResults([])
      setMentionQuery(null)
      await load()
    } finally {
      setBusy(false)
    }
  }

  async function saveEdit(id) {
    if (!editText.trim() || busy) return
    setBusy(true)
    try {
      const res = await fetch(\`\${API_BASE_URL}/api/reels/comments/action\`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "edit", id, content: editText.trim() }),
      })
      const j = await res.json().catch(() => null)
      if (j?.success) {
        setComments((prev) => prev.map((c) =>
          c.id === id ? { ...c, content: editText.trim(), edited_at: new Date().toISOString() } : c
        ))
        setEditingId(null); setEditText("")
      }
    } finally {
      setBusy(false)
    }
  }

  async function remove(id) {
    setBusy(true)
    try {
      const res = await fetch(\`\${API_BASE_URL}/api/reels/comments/action\`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "soft_delete", id }),
      })
      const j = await res.json().catch(() => null)
      if (j?.success) await load()
    } finally {
      setBusy(false)
    }
  }

  async function togglePin(c) {
    const action = c.pinned_at ? "unpin" : "pin"
    await fetch(\`\${API_BASE_URL}/api/reels/comments/action\`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, id: c.id }),
    }).then((r) => r.json()).catch(() => null)
    await load()
  }

  async function toggleReaction(commentId, emoji) {
    tap("light")
    const c = comments.find((x) => x.id === commentId)
    const myR = c?.my_reaction
    const action = myR === emoji ? "remove" : "set"
    const body = { source: "reel", commentId, action }
    if (action === "set") body.reaction = emoji
    await fetch(\`\${API_BASE_URL}/api/comment_reactions\`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null)
    // Optimistic update
    setComments((prev) => prev.map((x) => {
      if (x.id !== commentId) return x
      const counts = { ...(x.reaction_counts || {}) }
      if (action === "remove" && myR) {
        counts[myR] = Math.max((counts[myR] || 1) - 1, 0)
        if (counts[myR] === 0) delete counts[myR]
      } else {
        if (myR) {
          counts[myR] = Math.max((counts[myR] || 1) - 1, 0)
          if (counts[myR] === 0) delete counts[myR]
        }
        counts[emoji] = (counts[emoji] || 0) + 1
      }
      return { ...x, reaction_counts: counts, my_reaction: action === "set" ? emoji : null }
    }))
    setPickerFor(null)
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black/80 backdrop-blur-sm" onClick={onClose}>
      <div className="mt-auto w-full max-w-lg mx-auto bg-surface rounded-t-3xl flex flex-col max-h-[82svh]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 pt-4 pb-3 shrink-0 border-b border-white/8">
          <h3 className="text-cream font-bold text-[15px]">Comments</h3>
          <button onClick={onClose} className="w-8 h-8 rounded-full bg-white/[0.06] grid place-items-center" aria-label="Close">
            <X size={16} strokeWidth={2.5} className="text-muted" />
          </button>
        </div>

        <div ref={listRef} className="flex-1 overflow-y-auto px-4 py-3 flex flex-col gap-5">
          {loading ? (
            <div className="flex justify-center py-10">
              <div className="w-6 h-6 rounded-full border-2 border-purple-500 border-t-transparent animate-spin" />
            </div>
          ) : comments.length === 0 ? (
            <p className="text-muted text-[13px] text-center py-10">No comments yet. Be the first!</p>
          ) : (
            <div className="flex flex-col gap-5">
              {comments.map((root) => {
                const prof = profiles.get(root.user_id)
                const photoPath = photos.get(root.user_id)
                const name = prof?.display_name || prof?.username || "Someone"
                const mine = root.user_id === myId
                const rs = replyState.get(root.id) || {}
                const shownReplies = rs.rows ? rs.rows : (root.reply_preview || [])
                const totalReplies = root.reply_count || 0
                const shownCount = shownReplies.length
                const moreCount = rs.rows
                  ? (rs.hasMore ? "more" : 0)
                  : Math.max(totalReplies - shownCount, 0)

                return (
                  <div key={root.id} id={"comment-" + root.id}>
                    {renderComment(root, prof, photoPath, name, mine, false)}
                    {shownReplies.length > 0 && (
                      <div className="flex flex-col gap-3 mt-3 pl-11">
                        {shownReplies.map((rep) => {
                          const p2 = profiles.get(rep.user_id)
                          const ph2 = photos.get(rep.user_id)
                          const n2 = p2?.display_name || p2?.username || "Someone"
                          const mine2 = rep.user_id === myId
                          return <div key={rep.id} id={"comment-" + rep.id}>{renderComment(rep, p2, ph2, n2, mine2, true)}</div>
                        })}
                      </div>
                    )}
                    {(moreCount > 0 || rs.loading) && (
                      <button
                        onClick={() => loadReplies(root.id)}
                        disabled={rs.loading}
                        className="ml-11 mt-2 text-purple-400 text-[11.5px] font-semibold disabled:opacity-50"
                      >
                        {rs.loading ? "Loading…" : typeof moreCount === "number" ? \`View \${moreCount} more repl\${moreCount === 1 ? "y" : "ies"}\` : "View more replies"}
                      </button>
                    )}
                  </div>
                )
              })}

              {hasMore && (
                <button
                  onClick={loadMore}
                  disabled={loadingMore}
                  className="w-full py-2.5 text-purple-400 text-[12.5px] font-semibold text-center disabled:opacity-50"
                >
                  {loadingMore ? "Loading…" : "Load more comments"}
                </button>
              )}
            </div>
          )}
        </div>

        {replyingTo && (
          <div className="shrink-0 mx-3 mb-2 px-3 py-2 rounded-xl bg-elevated border border-purple-500/30 flex items-start gap-2">
            <CornerDownRight size={14} className="text-purple-300 mt-0.5 shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-purple-300 text-[10.5px] font-bold tracking-wide uppercase mb-0.5">
                Replying to {profiles.get(replyingTo.user_id)?.display_name || profiles.get(replyingTo.user_id)?.username || "Someone"}
              </p>
              <p className="text-muted text-[12px] truncate">{replyingTo.content}</p>
            </div>
            <button onClick={() => setReplyingTo(null)} className="w-6 h-6 rounded-full grid place-items-center text-muted shrink-0" aria-label="Cancel reply">
              <X size={14} strokeWidth={2.4} />
            </button>
          </div>
        )}

        <div className="px-3 py-3 border-t border-white/8 shrink-0" style={{ paddingBottom: "max(12px, var(--safe-bottom, 8px))" }}>
          {mentionResults.length > 0 && mentionQuery !== null && (
            <div className="mb-2 max-h-40 overflow-y-auto rounded-2xl bg-elevated border border-white/10">
              {mentionResults.map((u) => (
                <button
                  key={u.id}
                  onClick={() => {
                    tap("light")
                    setText((c) => c.replace(/@([a-z0-9_]{0,20})$/i, "@" + (u.username || "") + " "))
                    setMentionResults([]); setMentionQuery(null)
                  }}
                  className="w-full flex items-center gap-3 px-3 py-2.5 text-left active:bg-white/[0.04] border-b border-white/6 last:border-b-0"
                >
                  <span className="w-8 h-8 rounded-full bg-purple-600 grid place-items-center text-white font-black text-[11px] shrink-0">
                    {(u.display_name || u.username || "?")[0].toUpperCase()}
                  </span>
                  <div className="flex-1 min-w-0">
                    <p className="text-cream text-[13px] font-semibold truncate">{u.display_name || u.username}</p>
                    {u.username && <p className="text-muted text-[11px] truncate">@{u.username}</p>}
                  </div>
                </button>
              ))}
            </div>
          )}
          {!canComment ? (
            <div className="px-4 py-3 rounded-2xl bg-red-500/10 border border-red-500/30 text-center">
              <p className="text-red-300 text-[12.5px] font-semibold">{canCommentReason || "You can't comment here"}</p>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <input
                value={text}
                onChange={handleTextChange}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) submit() }}
                placeholder={replyingTo ? "Write a reply…" : "Add a comment…"}
                className="flex-1 h-11 rounded-full bg-white/[0.06] border border-white/10 px-4 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500"
              />
              <button
                onClick={submit}
                disabled={!text.trim() || busy}
                className="w-11 h-11 rounded-full grid place-items-center disabled:opacity-40 shrink-0"
                style={{ background: "linear-gradient(135deg, #EC4899 0%, #A855F7 100%)" }}
                aria-label="Send"
              >
                <Send size={18} strokeWidth={2.6} className="text-white" />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )

  function renderComment(c, prof, photoPath, name, mine, isReply) {
    const isOwner = reelOwnerId && reelOwnerId === myId
    const isPinned = !!c.pinned_at
    const showPin = isOwner && !isReply
    const counts = c.reaction_counts || {}
    const myReaction = c.my_reaction || null
    const reactCount = Object.values(counts).reduce((s, n) => s + n, 0)
    const isEditing = editingId === c.id
    return (
      <div className="flex items-start gap-2.5">
        <div className="w-9 h-9 rounded-full overflow-hidden bg-elevated border border-white/8 shrink-0">
          {photoPath ? (
            <img src={publicPhotoUrl(photoPath)} alt="" className="w-full h-full object-cover" />
          ) : (
            <div className="w-full h-full grid place-items-center text-purple-400 font-black text-sm">{name[0]}</div>
          )}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 mb-0.5">
            <span className="text-cream font-bold text-[12.5px] truncate">
              {name} {prof?.is_verified && <VerifiedBadge size={13} className="ml-1" />}
            </span>
            <span className="text-subtle text-[10.5px]">{new Date(c.created_at).toLocaleDateString()}</span>
            {c.edited_at && <span className="text-subtle text-[10.5px] italic">(edited)</span>}
            {isPinned && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9.5px] font-black tracking-wider uppercase text-amber-200 bg-amber-500/15 border border-amber-500/30">
                <Pin size={9} fill="currentColor" /> Pinned
              </span>
            )}
          </div>

          {isEditing ? (
            <div className="mt-1 flex flex-col gap-2">
              <input
                value={editText}
                onChange={(e) => setEditText(e.target.value.slice(0, 500))}
                onKeyDown={(e) => { if (e.key === "Enter") saveEdit(c.id); if (e.key === "Escape") { setEditingId(null); setEditText("") } }}
                autoFocus
                className="w-full h-10 rounded-xl bg-white/[0.06] border border-white/12 px-3 text-cream text-[13px] focus:outline-none focus:border-purple-500"
              />
              <div className="flex gap-2">
                <button onClick={() => saveEdit(c.id)} disabled={busy} className="h-8 px-3 rounded-full text-white text-[12px] font-bold disabled:opacity-50" style={{ background: "linear-gradient(135deg, #EC4899 0%, #A855F7 100%)" }}>Save</button>
                <button onClick={() => { setEditingId(null); setEditText("") }} className="h-8 px-3 rounded-full bg-white/[0.06] border border-white/10 text-cream text-[12px] font-bold">Cancel</button>
              </div>
            </div>
          ) : (
            <p className="text-cream/90 text-[13.5px] leading-[1.45] whitespace-pre-wrap break-words">{c.content}</p>
          )}

          {!isEditing && (
            <div className="flex items-center gap-3 mt-1.5 flex-wrap">
              <button
                onClick={() => toggleReaction(c.id, "❤️")}
                onContextMenu={(e) => { e.preventDefault(); setPickerFor(pickerFor === c.id ? null : c.id) }}
                className="flex items-center gap-1 text-[11.5px] font-semibold"
                style={{ color: myReaction ? "#EC4899" : "#888" }}
              >
                <Heart size={13} fill={myReaction ? "#EC4899" : "none"} color={myReaction ? "#EC4899" : "#888"} />
                {reactCount > 0 ? reactCount : ""}
              </button>
              {!isReply && (
                <button onClick={() => { tap("light"); setReplyingTo(c) }} className="text-muted text-[11.5px] font-semibold">Reply</button>
              )}
              {(mine || isOwner) && !c.deleted_at && (
                <>
                  {showPin && (
                    <button
                      onClick={() => togglePin(c)}
                      className={\`text-[11.5px] font-semibold inline-flex items-center gap-1 \${isPinned ? "text-amber-300" : "text-muted"}\`}
                    >
                      <Pin size={11} fill={isPinned ? "currentColor" : "none"} /> {isPinned ? "Unpin" : "Pin"}
                    </button>
                  )}
                  {mine && (
                    <button onClick={() => { setEditingId(c.id); setEditText(c.content) }} className="text-muted text-[11.5px] font-semibold inline-flex items-center gap-1">
                      <Pencil size={11} /> Edit
                    </button>
                  )}
                  <button onClick={() => remove(c.id)} className="text-red-400/80 text-[11.5px] font-semibold inline-flex items-center gap-1">
                    <Trash2 size={11} /> Delete
                  </button>
                </>
              )}
            </div>
          )}

          {pickerFor === c.id && (
            <div className="mt-1.5 flex gap-1 p-1.5 rounded-full bg-elevated border border-white/10 w-fit">
              {["❤️","😂","👍","😮","😢","😡"].map((e) => (
                <button key={e} onClick={() => toggleReaction(c.id, e)} className="w-7 h-7 rounded-full grid place-items-center text-[15px] hover:bg-white/10">{e}</button>
              ))}
            </div>
          )}
        </div>
      </div>
    )
  }
}
`;

// Replace the whole file: anchor on first import and last closing brace
const FIRST_IMPORT = "import { useCallback, useEffect, useRef, useState } from \"react\"";
const LAST_CLOSE = "\n}";
if (!orig.startsWith(FIRST_IMPORT)) stop("first import anchor not at start of file.");
const lastClose = orig.lastIndexOf(LAST_CLOSE);
if (lastClose === -1) stop("closing brace not found.");

const out = NEXT;

// Invariants
if (/\bsupabase\b/.test(out)) stop("supabase still present.");
if (out.includes("loadBlockedIds")) stop("loadBlockedIds still present.");
if (!out.includes("/api/reels/comments")) stop("BFF load call missing.");
if (!out.includes("/api/reels/comments/replies")) stop("replies route missing.");
if (!out.includes("/api/reels/comments/action")) stop("action route missing.");
if (!out.includes("/api/comment_reactions")) stop("reactions route missing.");
if (!out.includes("/api/profiles/mentions")) stop("mentions route missing.");
if (!out.includes("reaction_counts")) stop("new reaction model missing.");
if (!out.includes("reply_preview")) stop("reply preview missing.");
if (!out.includes("Load more comments")) stop("root load-more missing.");
if (!out.includes("View") || !out.includes("more repl")) stop("reply load-more missing.");
if (out.includes("reacts.size")) stop("old reaction model still present.");
if (out.includes("reacts.get(myId)")) stop("old my-reaction lookup still present.");
if (!out.includes("(mine || isOwner) && !c.deleted_at")) stop("owner moderation gate missing.");

console.log("ReelComments.jsx:");
console.log("  - removed: supabase, loadBlockedIds (11 Supabase calls)");
console.log("  - added: paginated root comments + replies via BFF");
console.log("  - added: aggregate reaction counts + my_reaction (Meta-safe)");
console.log("  - added: mention search via /api/profiles/mentions");
console.log("  - added: load-more for root comments and per-thread replies");
console.log("  - fixed: reel owner can pin/delete any comment, not just own");
console.log("  - fixed: edit is author-only");
console.log("  - fixed: canComment from server on load, not after first failed submit");
console.log("Old: " + orig.length + " chars. New: " + out.length + " chars.");
console.log("Delta: " + (out.length - orig.length) + " chars");

if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(FILE, out, "utf8");
console.log("Written: " + FILE);
