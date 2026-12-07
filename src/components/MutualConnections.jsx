import { API_BASE_URL } from "../lib/api"
import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { Users } from "lucide-react"
import { publicPhotoUrl } from "../lib/photo"
import { tap } from "../lib/haptic"

export default function MutualConnections({ userId, myId, accountType }) {
  const nav = useNavigate()
  const [loading, setLoading] = useState(true)
  const [mutuals, setMutuals] = useState([])
  const [commonCommunities, setCommonCommunities] = useState([])
  const [commonInterests, setCommonInterests] = useState([])

  useEffect(() => {
    if (!userId || !myId || userId === myId) { setLoading(false); return }
    let cancelled = false
    ;(async () => {
      setLoading(true)

      const r = await fetch(API_BASE_URL + "/api/mutual?user=" + encodeURIComponent(userId)).then(x => x.json()).catch(() => null)
      if (cancelled) return
      if (!r || !r.success) {
        console.error("[MutualConnections]", r)
        setMutuals([]); setCommonCommunities([]); setCommonInterests([]); setLoading(false)
        return
      }
      setMutuals((r.mutuals || []).map((p) => ({ id: p.id, _profile: p, _photo: p.photo ? publicPhotoUrl(p.photo) : null })))
      setCommonCommunities(r.communities || [])
      setCommonInterests(r.interests || [])
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [userId, myId])

  if (loading) return null
  const hasAny = mutuals.length > 0 || commonCommunities.length > 0 || commonInterests.length > 0
  if (!hasAny) return null

  return (
    <div className="mt-3 flex flex-col gap-3">
      {mutuals.length > 0 && (
        <button
          onClick={() => { tap("light") }}
          className="flex items-center gap-3 p-2.5 rounded-2xl bg-white/[0.03] border border-white/8 text-left"
        >
          <div className="flex -space-x-2 shrink-0">
            {mutuals.slice(0, 3).map((m) => (
              <span key={m.id} className="w-7 h-7 rounded-full overflow-hidden bg-purple-600 border-2 border-[#0B0B14] grid place-items-center text-white text-[10px] font-black">
                {m._photo ? <img src={m._photo} alt="" className="w-full h-full object-cover" /> : (m._profile?.display_name || "?")[0].toUpperCase()}
              </span>
            ))}
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-cream text-[12.5px] font-semibold truncate">
              {mutuals.slice(0, 2).map((m) => m._profile?.display_name || m._profile?.username || "Someone").join(", ")}
              {mutuals.length > 2 ? ` + ${mutuals.length - 2} more` : ""}
            </p>
            <p className="text-muted text-[11px]">
              {mutuals.length} mutual ${accountType === 'creator' ? 'follower' : 'match'}{mutuals.length === 1 ? "" : "s"}
            </p>
          </div>
        </button>
      )}

      {commonCommunities.length > 0 && (
        <div className="p-2.5 rounded-2xl bg-white/[0.03] border border-white/8">
          <p className="text-purple-400 text-[10px] font-black tracking-[0.16em] uppercase mb-2">Shared communities</p>
          <div className="flex flex-wrap gap-1.5">
            {commonCommunities.slice(0, 6).map((c) => (
              <button
                key={c.id}
                onClick={() => { tap("light"); nav('/communities/' + (c.slug || c.id)) }}
                className="h-7 px-2 rounded-full bg-purple-500/12 border border-purple-500/25 text-purple-100 text-[11px] font-semibold inline-flex items-center gap-1.5"
              >
                <span>{c.emoji || "🌐"}</span> {c.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {commonInterests.length > 0 && (
        <div className="p-2.5 rounded-2xl bg-white/[0.03] border border-white/8">
          <p className="text-purple-400 text-[10px] font-black tracking-[0.16em] uppercase mb-2">Shared interests</p>
          <div className="flex flex-wrap gap-1.5">
            {commonInterests.slice(0, 8).map((i) => (
              <span
                key={i.id}
                className="h-7 px-2.5 rounded-full text-[11px] font-semibold border border-purple-500/30 text-purple-100"
                style={{ background: "linear-gradient(135deg, rgba(124,58,237,0.20) 0%, rgba(236,72,153,0.10) 100%)" }}
              >
                {i.name}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
