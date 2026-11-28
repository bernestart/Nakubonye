import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowLeft, Plus, Search, X } from "lucide-react"
import { API_BASE_URL } from "../lib/api"
import { useAuth } from "../lib/auth"
import { publicPhotoUrl } from "../lib/photo"
import { tap } from "../lib/haptic"
import BrandGlow from "../components/BrandGlow"
import AppHeader from "../components/AppHeader"

export default function InnerCircle() {
  const nav = useNavigate()
  const { session } = useAuth()
  const myId = session?.user?.id

  const [loading, setLoading] = useState(true)
  const [members, setMembers] = useState([])
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [results, setResults] = useState([])
  const [searching, setSearching] = useState(false)

  async function load() {
    if (!myId) return

    setLoading(true)

    try {
      const response = await fetch(`${API_BASE_URL}/api/inner-circle`)
      const body = await response.json()

      if (!response.ok || body.success === false) {
        throw new Error(body.error || "INNER_CIRCLE_LOAD_FAILED")
      }

      const rows = Array.isArray(body.data) ? body.data : []

      setMembers(rows.map((row) => ({
        id: row.id,
        _profile: {
          id: row.id,
          display_name: row.display_name,
          username: row.username,
          is_verified: row.is_verified,
        },
        _photo: row.primary_photo_path
          ? publicPhotoUrl(row.primary_photo_path)
          : null,
      })))
    } catch (error) {
      console.error("[inner-circle/load]", error)
      setMembers([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [myId])

  useEffect(() => {
    if (!searchOpen) return

    const q = query.trim()

    if (q.length < 2) {
      setResults([])
      setSearching(false)
      return
    }

    let cancelled = false
    setSearching(true)

    const t = setTimeout(async () => {
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/search?q=${encodeURIComponent(q)}&limit=20`
        )
        const body = await response.json()

        if (!response.ok || body.success === false) {
          throw new Error(body.error || "SEARCH_FAILED")
        }

        if (cancelled) return

        const existing = new Set(members.map((member) => member.id))
        const people = Array.isArray(body.data?.people) ? body.data.people : []

        setResults(people.filter((user) => !existing.has(user.id)))
      } catch (error) {
        console.error("[circle search]", error)
        if (!cancelled) setResults([])
      } finally {
        if (!cancelled) setSearching(false)
      }
    }, 250)

    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [query, searchOpen, members])

  async function add(user) {
    tap("light")
    if (!myId) return

    const optimistic = {
      id: user.id,
      _profile: user,
      _photo: user.primary_photo_path
        ? publicPhotoUrl(user.primary_photo_path)
        : null,
    }

    setMembers((current) => [optimistic, ...current])
    setQuery("")
    setSearchOpen(false)
    setResults([])

    try {
      const response = await fetch(`${API_BASE_URL}/api/inner-circle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ member_id: user.id }),
      })
      const body = await response.json()

      if (!response.ok || body.success === false) {
        throw new Error(body.error || "INNER_CIRCLE_ADD_FAILED")
      }
    } catch (error) {
      console.error("[inner-circle/add]", error)
      setMembers((current) => current.filter((member) => member.id !== user.id))
      alert("Could not add this person to Favorites.")
    }
  }

  async function remove(id) {
    tap("light")

    const previous = members
    setMembers((current) => current.filter((member) => member.id !== id))

    try {
      const response = await fetch(
        `${API_BASE_URL}/api/inner-circle/${encodeURIComponent(id)}`,
        { method: "DELETE" }
      )
      const body = await response.json()

      if (!response.ok || body.success === false) {
        throw new Error(body.error || "INNER_CIRCLE_REMOVE_FAILED")
      }
    } catch (error) {
      console.error("[inner-circle/remove]", error)
      setMembers(previous)
      alert("Could not remove this person from Favorites.")
    }
  }

  return (
    <div style={{ position: "fixed", inset: 0, margin: "0 auto", maxWidth: 480, display: "flex", flexDirection: "column", background: "#0B0B14", overflow: "hidden" }}>
      <BrandGlow />
      <AppHeader />
      <div className="flex-1 overflow-y-auto pb-24">
        <div className="flex items-center gap-3 px-4 py-3 border-b border-white/8">
          <button
            onClick={() => { tap("light"); nav(-1) }}
            className="w-9 h-9 rounded-full grid place-items-center bg-white/[0.06] border border-white/10"
            aria-label="Back"
          >
            <ArrowLeft size={18} className="text-cream" />
          </button>
          <h1 className="text-cream font-extrabold text-[16px] flex-1">Favorites</h1>
          <button
            onClick={() => { tap("light"); setSearchOpen((v) => !v) }}
            className="h-9 px-3 rounded-full bg-white/[0.06] border border-white/10 text-cream font-bold text-[12.5px] inline-flex items-center gap-1.5"
          >
            {searchOpen ? <X size={14} /> : <Plus size={14} />} {searchOpen ? "Cancel" : "Add"}
          </button>
        </div>

        <p className="px-4 py-3 text-muted text-[12.5px] leading-relaxed">
          Your Favorites is a private list of people you share close content with — stories, posts, and more.
        </p>

        {searchOpen && (
          <div className="px-4 pb-3">
            <div className="relative">
              <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value.slice(0, 40))}
                placeholder="Search by name or username…"
                autoFocus
                className="w-full h-11 rounded-full bg-white/[0.06] border border-white/10 pl-10 pr-4 text-cream text-[14px] placeholder:text-muted focus:outline-none focus:border-purple-500"
              />
            </div>
            {searching && <p className="text-subtle text-[12px] text-center py-2">Searching…</p>}
            {!searching && query.length >= 2 && results.length === 0 && (
              <p className="text-subtle text-[12px] text-center py-2">No results</p>
            )}
            <div className="flex flex-col gap-1 mt-2">
              {results.map((u) => (
                <button
                  key={u.id}
                  onClick={() => add(u)}
                  className="flex items-center gap-3 p-2.5 rounded-2xl bg-white/[0.03] border border-white/8 text-left"
                >
                  <span className="w-10 h-10 rounded-full bg-purple-600 grid place-items-center text-white font-black text-[14px]">
                    {(u.display_name || u.username || "?")[0].toUpperCase()}
                  </span>
                  <div className="flex-1 min-w-0">
                    <p className="text-cream font-semibold text-[13.5px] truncate">{u.display_name || u.username}</p>
                    {u.username && <p className="text-muted text-[11.5px] truncate">@{u.username}</p>}
                  </div>
                  <Plus size={16} className="text-purple-300" />
                </button>
              ))}
            </div>
          </div>
        )}

        {loading ? (
          <div className="px-4 flex flex-col gap-2">
            {[0, 1, 2].map((i) => <div key={i} className="h-14 rounded-2xl bg-white/[0.03] shimmer" />)}
          </div>
        ) : members.length === 0 ? (
          <div className="py-16 text-center px-6">
            <p className="text-[42px] mb-2">💫</p>
            <p className="text-cream font-bold text-[14.5px] mb-1">Favorites is empty</p>
            <p className="text-muted text-[12.5px]">Tap Add to bring people in.</p>
          </div>
        ) : (
          <div className="px-4 flex flex-col gap-1">
            {members.map((m) => (
              <div key={m.id} className="flex items-center gap-3 p-2.5 rounded-2xl bg-white/[0.03] border border-white/8">
                <button
                  onClick={() => { tap("light"); nav("/profile/" + m.id) }}
                  className="w-11 h-11 rounded-full overflow-hidden bg-purple-600 grid place-items-center text-white font-black shrink-0"
                >
                  {m._photo ? <img src={m._photo} alt="" className="w-full h-full object-cover" /> : (m._profile?.display_name || "?")[0].toUpperCase()}
                </button>
                <div className="flex-1 min-w-0">
                  <p className="text-cream font-semibold text-[13.5px] truncate">{m._profile?.display_name || m._profile?.username || "User"}</p>
                  {m._profile?.username && <p className="text-muted text-[11.5px] truncate">@{m._profile.username}</p>}
                </div>
                <button
                  onClick={() => remove(m.id)}
                  className="h-9 px-3 rounded-full bg-white/[0.06] border border-white/10 text-red-300 font-bold text-[12px]"
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
