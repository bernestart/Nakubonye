import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react"
import { useAuth } from "./auth"
import { API_BASE_URL } from "./api"

const SettingsCtx = createContext(null)

export function SettingsProvider({ children }) {
  const { session } = useAuth()
  const userId = session?.user?.id || null

  const [settings, setSettings] = useState({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  // Prevent an old account's GET response from landing after a session change.
  const loadVersionRef = useRef(0)

  // Per-field versions prevent a failed older PATCH from rolling back a newer save.
  const fieldVersionRef = useRef(new Map())

  useEffect(() => {
    const loadVersion = ++loadVersionRef.current
    let cancelled = false

    fieldVersionRef.current.clear()
    setError(null)

    if (!userId) {
      setSettings({})
      setLoading(false)
      return () => {
        cancelled = true
      }
    }

    setSettings({})
    setLoading(true)

    ;(async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/user-settings`)
        const body = await res.json().catch(() => null)

        if (!res.ok || !body?.success || !body.settings) {
          throw new Error(body?.error || `HTTP ${res.status}`)
        }

        if (!cancelled && loadVersionRef.current === loadVersion) {
          setSettings(body.settings)
        }
      } catch (e) {
        if (!cancelled && loadVersionRef.current === loadVersion) {
          const message = String(e?.message || e).slice(0, 160)
          console.warn(`[settings] load failed: ${message}`)
          setError("Could not load your settings. Please try again.")
          setSettings({})
        }
      } finally {
        if (!cancelled && loadVersionRef.current === loadVersion) {
          setLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [userId])

  const update = useCallback(async (patch) => {
    if (!userId || !patch || typeof patch !== "object" || Array.isArray(patch)) {
      return false
    }

    const entries = Object.entries(patch)
    if (!entries.length) return true

    const previous = {}
    const versions = {}

    setSettings((current) => {
      for (const [key] of entries) {
        previous[key] = current[key]
        const nextVersion = (fieldVersionRef.current.get(key) || 0) + 1
        fieldVersionRef.current.set(key, nextVersion)
        versions[key] = nextVersion
      }

      return { ...current, ...patch }
    })

    setError(null)

    try {
      const res = await fetch(`${API_BASE_URL}/api/user-settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      })
      const body = await res.json().catch(() => null)

      if (!res.ok || !body?.success) {
        throw new Error(body?.error || `HTTP ${res.status}`)
      }

      return true
    } catch (e) {
      const message = String(e?.message || e).slice(0, 160)
      console.warn(`[settings] save failed: ${message}`)

      // Only roll back fields that have not received a newer optimistic update.
      setSettings((current) => {
        const next = { ...current }

        for (const [key] of entries) {
          if (fieldVersionRef.current.get(key) === versions[key]) {
            if (previous[key] === undefined) delete next[key]
            else next[key] = previous[key]
          }
        }

        return next
      })

      setError("Your setting was not saved. Please try again.")

      // Existing consumers do not render provider errors yet, so fail visibly.
      if (typeof window !== "undefined" && typeof window.alert === "function") {
        window.alert("Your setting was not saved. Please try again.")
      }

      return false
    }
  }, [userId])

  return (
    <SettingsCtx.Provider value={{
      settings,
      loading,
      error,
      update,
      setSettings,
    }}>
      {children}
    </SettingsCtx.Provider>
  )
}

export function useSettings() {
  const value = useContext(SettingsCtx)

  if (!value) {
    throw new Error("useSettings must be used inside SettingsProvider")
  }

  return value
}

// Canonical values written to user_settings.
// "followers" means: people the settings owner follows.
// The worker temporarily accepts legacy "following" while existing data transitions.
export const AUDIENCE_LEVELS = [
  { id: "everyone", label: "Everyone" },
  { id: "matches", label: "Matches" },
  { id: "followers", label: "People I follow" },
  { id: "nobody", label: "Nobody" },
]

export const PROFILE_VISIBILITY_LEVELS = [
  { id: "public", label: "Everyone" },
  { id: "matches", label: "Matches" },
  { id: "followers", label: "People I follow" },
  { id: "nobody", label: "Nobody" },
]

export const LOCATION_LEVELS = [
  { id: "everyone", label: "Everyone" },
  { id: "matches", label: "Matches" },
  { id: "nobody", label: "Nobody" },
]

export const REQUEST_LEVELS = [
  { id: "everyone", label: "Everyone" },
  { id: "matches", label: "Matches" },
  { id: "nobody", label: "Nobody" },
]

export const TAG_LEVELS = [
  { id: "everyone", label: "Everyone" },
  { id: "matches", label: "Matches" },
  { id: "followers", label: "People I follow" },
  { id: "nobody", label: "Nobody" },
]

export const VISIBILITY_LEVELS = [
  { id: "everyone", label: "Everyone" },
  { id: "matches", label: "Matches" },
  { id: "followers", label: "People I follow" },
  { id: "only_me", label: "Only me" },
]
