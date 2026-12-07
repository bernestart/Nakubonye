import { API_BASE_URL } from "../lib/api"
import { useEffect, useState } from "react"
import { UserPlus, UserCheck } from "lucide-react"
import { supabase } from "../lib/supabase"
import { useAuth } from "../lib/auth"
import { tap } from "../lib/haptic"

export default function FollowButton({ userId, size = "md", onFollowChange }) {
  const { session } = useAuth()
  const myId = session?.user?.id
  const [state, setState] = useState("loading") // "follow" | "following" | "follow_back" | "self"
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!myId || !userId || userId === myId) { setState("self"); return }
    let cancelled = false
    ;(async () => {
      const r = await fetch(API_BASE_URL + "/api/follow/status?user=" + encodeURIComponent(userId)).then(x => x.json()).catch(() => null)
      if (cancelled) return
      if (!r || !r.success) { console.error("[FollowButton/load]", r); setState("follow"); return }
      if (r.following) setState("following")
      else if (r.followedBy) setState("follow_back")
      else setState("follow")
    })()
    return () => { cancelled = true }
  }, [myId, userId])

  if (!myId || !userId || userId === myId || state === "self" || state === "loading") return null

  async function toggle() {
    if (busy) return
    setBusy(true); tap("light")

    if (state === "following") {
      const prev = state
      setState("follow"); onFollowChange?.(false)
      const r = await fetch(API_BASE_URL + "/api/follow?user=" + encodeURIComponent(userId), { method: "DELETE" }).then(x => x.json()).catch(() => null)
      if (!r || !r.success) {
        console.error("[FollowButton/delete]", r)
        setState(prev); onFollowChange?.(true)
      }
    } else {
      const prev = state
      setState("following"); onFollowChange?.(true)
      const r = await fetch(API_BASE_URL + "/api/follow", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId }) }).then(x => x.json()).catch(() => null)
      if (!r || !r.success) {
        console.error("[FollowButton/follow]", r)
        setState(prev); onFollowChange?.(false)
      }
    }
    setBusy(false)
  }

  const isSmall = size === "sm"
  const cls = isSmall
    ? "h-7 px-2.5 rounded-full flex items-center gap-1 font-bold text-[11.5px]"
    : "h-9 px-3.5 rounded-full flex items-center gap-1.5 font-bold text-[13px]"
  const iconSize = isSmall ? 12 : 14
  const label = state === "following" ? "Following" : state === "follow_back" ? "Follow Back" : "Follow"

  return (
    <button
      onClick={toggle}
      disabled={busy}
      className={cls + " transition-all disabled:opacity-50"}
      style={{
        background: state === "following"
          ? "rgba(255,255,255,0.06)"
          : "linear-gradient(135deg, #EC4899 0%, #A855F7 100%)",
        border: state === "following" ? "1px solid rgba(255,255,255,0.15)" : "1px solid transparent",
        color: state === "following" ? "#999" : "#fff",
        boxShadow: state === "following" ? "none" : "0 4px 12px rgba(236,72,153,0.35)",
      }}
    >
      {state === "following" ? <UserCheck size={iconSize} /> : <UserPlus size={iconSize} />}
      <span>{label}</span>
    </button>
  )
}
