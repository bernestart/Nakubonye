import { API_BASE_URL } from "./api"

// All drafts go through the BFF. The worker takes user_id from the session.
// userId params are kept only so existing call sites don't change.
async function draftsRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) }
  if (options.body !== undefined) headers["Content-Type"] = "application/json"
  const res = await fetch(API_BASE_URL + path, { ...options, headers })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch {}
  if (!res.ok || json?.success === false) {
    throw new Error(json?.error || ("Drafts request failed (" + res.status + ")"))
  }
  return json?.data ?? null
}

export async function saveDraftNow(userId, kind, payload, previewUrl) {
  if (!userId || !kind) return null
  return draftsRequest("/api/drafts", {
    method: "PUT",
    body: JSON.stringify({ kind, payload: payload ?? {}, preview_url: previewUrl || null })
  })
}

// Debounced auto-save helper. Returns a function that schedules a save.
export function autosaveDraft(userId, kind, payload, previewUrl) {
  let timer = null
  return function schedule() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(async () => {
      try { await saveDraftNow(userId, kind, payload, previewUrl) }
      catch (e) { console.warn("draft autosave failed", e) }
    }, 1200)
  }
}

export async function getDraft(id) {
  if (!id) return null
  return draftsRequest("/api/drafts/" + encodeURIComponent(id), { method: "GET" })
}

export async function deleteDraft(id) {
  if (!id) return
  try { await draftsRequest("/api/drafts/" + encodeURIComponent(id), { method: "DELETE" }) }
  catch (e) { console.warn("draft delete failed", e) }
}

export async function deleteDraftsByKind(userId, kind) {
  if (!userId || !kind) return
  try { await draftsRequest("/api/drafts?kind=" + encodeURIComponent(kind), { method: "DELETE" }) }
  catch (e) { console.warn("draft delete by kind failed", e) }
}

export async function listDrafts(userId) {
  if (!userId) return []
  try { return (await draftsRequest("/api/drafts", { method: "GET" })) || [] }
  catch (e) { console.warn("draft list failed", e); return [] }
}
