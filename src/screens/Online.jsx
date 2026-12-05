import { useCallback, useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowLeft, Users, RefreshCw } from "lucide-react"
import VerifiedBadge from "../components/VerifiedBadge"
import { API_BASE_URL } from '../lib/api';
import { useAuth } from "../lib/auth"
import { publicPhotoUrl } from "../lib/photo"
import { tap } from "../lib/haptic"

export default function Online() {
  const nav = useNavigate()
  const { session } = useAuth()
  const myId = session?.user?.id
  const [people, setPeople] = useState([])
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!myId) return
    setLoading(true)
    try {
      const res = await fetch(API_BASE_URL + "/api/online")
      const j = await res.json().catch(() => null)
      if (!res.ok || !j || !j.success) throw new Error((j && j.error) || "HTTP " + res.status)
      setPeople((j.people || []).map((u) => ({ ...u, photo_url: publicPhotoUrl(u.photo_path) })))
    } catch (e) {
      console.warn("[online] load failed: " + String((e && e.message) || e).slice(0, 120))
    } finally {
      setLoading(false)
    }
  }, [myId])

  useEffect(() => { load() }, [load])

  // Auto-refresh every 20s
  useEffect(() => {
    const i = setInterval(load, 20000)
    return () => clearInterval(i)
  }, [load])

  return (
    <div
      className="mobile-shell flex flex-col relative"
      style={{
        position: "fixed", inset: 0,
        margin: "0 auto", maxWidth: 480,
        background: "#0B0B14",
        paddingTop: "var(--safe-top, 32px)",
      }}
    >
      <header className="shrink-0 flex items-center gap-2 px-3 h-12 border-b border-white/8">
        <button
          onClick={() => nav(-1)}
          className="w-9 h-9 rounded-full grid place-items-center text-muted"
          aria-label="Back"
        >
          <ArrowLeft size={20} strokeWidth={2.3} />
        </button>
        <div className="flex-1">
          <p className="text-cream font-bold text-[15px]">Online now</p>
          <p className="text-subtle text-[11.5px] flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" style={{ boxShadow: "0 0 6px rgba(52,211,153,0.9)" }} />
            {people.length} {people.length === 1 ? "person" : "people"} active
          </p>
        </div>
        <button
          onClick={() => { tap("light"); load() }}
          className="w-9 h-9 rounded-full grid place-items-center text-muted"
          aria-label="Refresh"
        >
          <RefreshCw size={17} strokeWidth={2.3} className={loading ? "animate-spin" : ""} />
        </button>
      </header>

      <div className="flex-1 overflow-y-auto px-3 py-3 pb-10">
        {loading && people.length === 0 ? (
          <div className="grid place-items-center h-40 text-muted text-[13px]">Loading…</div>
        ) : people.length === 0 ? (
          <div className="grid place-items-center py-16 text-center px-6">
            <div>
              <div className="w-14 h-14 rounded-full bg-purple-500/12 grid place-items-center mx-auto mb-3">
                <Users size={22} className="text-purple-300" />
              </div>
              <p className="text-cream font-bold text-[15px] mb-1">No one online</p>
              <p className="text-muted text-[13px]">Check back soon — we'll refresh automatically.</p>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {people.map((u) => (
              <button
                key={u.id}
                onClick={() => { tap("light"); nav("/profile/" + u.id) }}
                className="flex items-center gap-4 px-4 py-3.5 border-b border-white/6 text-left active:bg-white/[0.03]"
              >
                <div className="relative shrink-0">
                  <span className="w-12 h-12 rounded-full overflow-hidden bg-elevated border border-white/8 block">
                    {u.photo_url ? (
                      <img src={u.photo_url} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <span className="w-full h-full grid place-items-center text-purple-400 font-black text-base">
                        {(u.display_name || "?")[0]}
                      </span>
                    )}
                  </span>
                  <span
                    className="absolute bottom-0 right-0 w-3.5 h-3.5 rounded-full border-2"
                    style={{ background: "#22C55E", borderColor: "#0B0B14", boxShadow: "0 0 6px rgba(34,197,94,0.8)" }}
                  />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-cream font-semibold text-[14px] truncate">
                    {u.display_name || u.username}
                    {u.is_verified && <VerifiedBadge size={14} className="ml-1" />}
                  </p>
                  <p className="text-muted text-[12px] truncate">
                    {u.city ? "📍 " + u.city : u.username ? "@" + u.username : "Online now"}
                  </p>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
