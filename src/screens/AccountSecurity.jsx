import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Smartphone, Monitor, ArrowLeft, Key, Mail, Check, Eye, EyeOff, AlertCircle, Trash2, ChevronRight } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { API_BASE_URL } from '../lib/api'
import { tap } from '../lib/haptic'
import BrandGlow from '../components/BrandGlow'
import DeleteAccountModal from '../components/DeleteAccountModal'

export default function AccountSecurity() {
  const nav = useNavigate()
  const { session } = useAuth()

  // Password section
  const [currentPw, setCurrentPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [pwBusy, setPwBusy] = useState(false)
  const [pwErr, setPwErr] = useState('')
  const [pwOk, setPwOk] = useState(false)

  // Email section
  const [newEmail, setNewEmail] = useState('')
  const [emailBusy, setEmailBusy] = useState(false)
  const [emailErr, setEmailErr] = useState('')
  const [emailOk, setEmailOk] = useState(false)
  const [emailStep, setEmailStep] = useState('enter')
  const [emailCode, setEmailCode] = useState('')
  const [pendingEmail, setPendingEmail] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [loginEvents, setLoginEvents] = useState([])
  const [signOutOthersBusy, setSignOutOthersBusy] = useState(false)
  const [signOutMsg, setSignOutMsg] = useState("")
  const [loginLoading, setLoginLoading] = useState(true)

  async function authRequest(path, options = {}) {
    const headers = { ...(options.headers || {}) }
    if (options.body !== undefined && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json"
    }
    const res = await fetch(API_BASE_URL + path, { ...options, headers })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch {}
    if (!res.ok) {
      const msg =
        (json && (json.message || json.error || json.code)) ||
        (res.status === 401 ? "Session expired. Please log in again." : "Request failed")
      throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg))
    }
    return json || {}
  }

  useEffect(() => {
    if (!session?.user?.id) return
    let cancelled = false
    ;(async () => {
      try {
        const json = await authRequest("/api/auth/list-sessions", { method: "GET" })
        const rows = Array.isArray(json) ? json : (json?.sessions || json?.data || [])
        if (!cancelled) setLoginEvents(rows.slice(0, 8))
      } catch (e) {
        console.warn("sessions load failed", e)
        if (!cancelled) setLoginEvents([])
      } finally {
        if (!cancelled) setLoginLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [session?.user?.id])

  async function signOutOthers() {
    if (signOutOthersBusy) return
    if (!confirm("Sign out of all other devices? You'll stay signed in here.")) return
    setSignOutOthersBusy(true); setSignOutMsg(""); tap("light")
    try {
      await authRequest("/api/auth/revoke-other-sessions", { method: "POST" })
      setSignOutMsg("Signed out of all other devices")
      setLoginEvents((items) => items.slice(0, 1))
    } catch (e) {
      setSignOutMsg(e.message || String(e))
    } finally {
      setSignOutOthersBusy(false)
    }
  }


  async function changePassword() {
    setPwErr(''); setPwOk(false)
    if (!currentPw) { setPwErr('Enter your current password'); return }
    if (newPw.length < 8) { setPwErr('New password must be at least 8 characters'); return }
    if (newPw !== confirmPw) { setPwErr('Passwords do not match'); return }
    if (!session?.user?.email) { setPwErr('Session expired. Please log in again.'); return }
    setPwBusy(true); tap('light')
    try {
      await authRequest("/api/auth/change-password", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: currentPw,
          newPassword: newPw,
          revokeOtherSessions: false
        })
      })
      setPwOk(true); setCurrentPw(''); setNewPw(''); setConfirmPw('')
      setTimeout(() => setPwOk(false), 3000)
    } catch (e) {
      setPwErr(e.message || String(e))
    } finally {
      setPwBusy(false)
    }
  }

  async function requestCurrentEmailCode(override) {
    setEmailErr(''); setEmailOk(false)

    const em = (typeof override === 'string' ? override : newEmail)
      .trim()
      .toLowerCase()

    if (!em.includes('@')) {
      setEmailErr('Enter a valid email')
      return
    }

    if (em === (session?.user?.email || '').toLowerCase()) {
      setEmailErr('That is already your email')
      return
    }

    if (!session?.user?.email) {
      setEmailErr('Session expired. Please log in again.')
      return
    }

    setEmailBusy(true)
    tap('light')

    try {
      await authRequest("/api/auth/email-otp/send-verification-otp", {
        method: "POST",
        body: JSON.stringify({
          email: session.user.email,
          type: "email-verification"
        })
      })

      setPendingEmail(em)
      setEmailCode('')
      setEmailStep('current')
    } catch (e) {
      setEmailErr(e.message || String(e))
    } finally {
      setEmailBusy(false)
    }
  }

  async function verifyCurrentEmailCode() {
    setEmailErr('')

    const code = emailCode.trim()

    if (!/^\d{6}$/.test(code)) {
      setEmailErr('Enter the 6-digit code from your current email')
      return
    }

    setEmailBusy(true)
    tap('light')

    try {
      await authRequest("/api/auth/email-otp/request-email-change", {
        method: "POST",
        body: JSON.stringify({
          newEmail: pendingEmail,
          otp: code
        })
      })

      setEmailCode('')
      setEmailStep('new')
    } catch (e) {
      setEmailErr(
        /invalid|expired|otp/i.test(e.message || "")
          ? 'Wrong or expired code. Request a new code and try again.'
          : (e.message || String(e))
      )
    } finally {
      setEmailBusy(false)
    }
  }

  async function confirmNewEmailCode() {
    setEmailErr('')

    const code = emailCode.trim()

    if (!/^\d{6}$/.test(code)) {
      setEmailErr('Enter the 6-digit code from your new email')
      return
    }

    setEmailBusy(true)
    tap('light')

    try {
      await authRequest("/api/auth/email-otp/change-email", {
        method: "POST",
        body: JSON.stringify({
          newEmail: pendingEmail,
          otp: code
        })
      })

      setEmailOk(true)
      setEmailStep('done')
      setNewEmail('')
      setEmailCode('')
    } catch (e) {
      setEmailErr(
        /invalid|expired|otp/i.test(e.message || "")
          ? 'Wrong or expired code. Restart verification to request new codes.'
          : (e.message || String(e))
      )
    } finally {
      setEmailBusy(false)
    }
  }

  function restartEmailChange() {
    setEmailStep('enter')
    setEmailCode('')
    setPendingEmail('')
    setEmailErr('')
    setEmailOk(false)
  }

  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
      margin: '0 auto', maxWidth: 480,
      display: 'flex', flexDirection: 'column',
      background: '#0B0B14', overflow: 'hidden',
    }}>
      <BrandGlow variant="default" />

      <header style={{ height: 52, flexShrink: 0 }} className="px-3 flex items-center gap-2">
        <button onClick={() => nav(-1)} className="w-9 h-9 rounded-full grid place-items-center text-muted" aria-label="Back">
          <ArrowLeft size={20} strokeWidth={2.3} />
        </button>
        <span className="text-cream font-bold text-[15px]">Account & security</span>
      </header>

      <div className="flex-1 overflow-y-auto px-5 py-4 pb-10">
        {/* Current email */}
        <div className="mb-6">
          <p className="text-purple-400 text-[10.5px] font-black tracking-[0.16em] uppercase mb-2">
            Signed in as
          </p>
          <div className="flex items-center gap-2 px-4 py-3 rounded-2xl bg-white/[0.04] border border-white/8">
            <Mail size={16} className="text-muted shrink-0" />
            <span className="text-cream text-[14px] truncate">{session?.user?.email}</span>
          </div>
        </div>

        {/* Password section */}
        <div className="mb-6">
          <p className="text-purple-400 text-[10.5px] font-black tracking-[0.16em] uppercase mb-3">
            Change password
          </p>
          <div className="flex flex-col gap-3 py-4 border-b border-white/6">
            <div>
              <label className="block text-muted text-[12px] font-semibold mb-1.5">Current password</label>
              <input
                type={showPw ? 'text' : 'password'}
                value={currentPw}
                onChange={(e) => setCurrentPw(e.target.value)}
                placeholder="Your current password"
                autoComplete="current-password"
                disabled={pwBusy}
                className="w-full bg-elevated border border-white/10 rounded-xl px-4 py-3 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500 disabled:opacity-50"
              />
            </div>
            <div>
              <label className="block text-muted text-[12px] font-semibold mb-1.5">New password</label>
              <div className="relative">
                <input
                  type={showPw ? 'text' : 'password'}
                  value={newPw}
                  onChange={(e) => setNewPw(e.target.value)}
                  placeholder="At least 6 characters"
                  autoComplete="new-password"
                  disabled={pwBusy}
                  className="w-full bg-elevated border border-white/10 rounded-xl px-4 py-3 pr-11 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500 disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={() => setShowPw(!showPw)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 grid place-items-center text-muted"
                  aria-label={showPw ? 'Hide' : 'Show'}
                >
                  {showPw ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </div>
            <div>
              <label className="block text-muted text-[12px] font-semibold mb-1.5">Confirm new password</label>
              <input
                type={showPw ? 'text' : 'password'}
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
                placeholder="Type it again"
                autoComplete="new-password"
                disabled={pwBusy}
                className="w-full bg-elevated border border-white/10 rounded-xl px-4 py-3 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500 disabled:opacity-50"
              />
            </div>

            {pwErr && (
              <div className="flex items-start gap-2 text-danger text-[12.5px] bg-danger/10 border border-danger/30 rounded-2xl px-3 py-2.5">
                <AlertCircle size={14} className="shrink-0 mt-0.5" />
                <span>{pwErr}</span>
              </div>
            )}
            {pwOk && (
              <div className="flex items-start gap-2 text-emerald-300 text-[12.5px] bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-3 py-2.5">
                <Check size={14} className="shrink-0 mt-0.5" />
                <span>Password updated ✓</span>
              </div>
            )}

            <button
              type="button"
              onClick={changePassword}
              disabled={pwBusy}
              className="w-full h-11 rounded-full text-white font-bold text-[14px] disabled:opacity-50 flex items-center justify-center gap-2"
              style={{ background: 'linear-gradient(135deg, #EC4899 0%, #A855F7 100%)' }}
            >
              <Key size={15} strokeWidth={2.4} />
              {pwBusy ? 'Updating…' : 'Update password'}
            </button>
          </div>
        </div>

        {/* Email section */}
        <div className="mb-6">
          <p className="text-purple-400 text-[10.5px] font-black tracking-[0.16em] uppercase mb-3">
            Change email
          </p>
          <div className="flex flex-col gap-3 py-4 border-b border-white/6">
            {emailStep === 'enter' && (
              <div>
                <label className="block text-muted text-[12px] font-semibold mb-1.5">
                  New email
                </label>
                <input
                  type="email"
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="you@example.com"
                  autoComplete="email"
                  disabled={emailBusy}
                  className="w-full bg-elevated border border-white/10 rounded-xl px-4 py-3 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500 disabled:opacity-50"
                />
              </div>
            )}

            {(emailStep === 'current' || emailStep === 'new') && (
              <div>
                <label className="block text-muted text-[12px] font-semibold mb-1.5">
                  {emailStep === 'current'
                    ? 'Code sent to your current email'
                    : 'Code sent to ' + pendingEmail}
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={emailCode}
                  onChange={(e) =>
                    setEmailCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                  }
                  placeholder="123456"
                  disabled={emailBusy}
                  className="w-full bg-elevated border border-white/10 rounded-xl px-4 py-3 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500 disabled:opacity-50 tracking-[0.3em]"
                />
              </div>
            )}

            {emailStep === 'new' && (
              <p className="text-muted text-[12px] leading-relaxed">
                Your current email was verified. Now enter the separate code sent to your new email.
              </p>
            )}

            {emailErr && (
              <div className="flex items-start gap-2 text-danger text-[12.5px] bg-danger/10 border border-danger/30 rounded-2xl px-3 py-2.5">
                <AlertCircle size={14} className="shrink-0 mt-0.5" />
                <span>{emailErr}</span>
              </div>
            )}

            {emailOk && (
              <div className="flex items-start gap-2 text-emerald-300 text-[12.5px] bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-3 py-2.5">
                <Check size={14} className="shrink-0 mt-0.5" />
                <span>
                  Your email is now <strong>{pendingEmail}</strong>.
                </span>
              </div>
            )}

            {emailStep !== 'done' && (
              <button
                type="button"
                onClick={
                  emailStep === 'enter'
                    ? requestCurrentEmailCode
                    : emailStep === 'current'
                      ? verifyCurrentEmailCode
                      : confirmNewEmailCode
                }
                disabled={emailBusy}
                className="w-full h-11 rounded-full bg-white/[0.06] border border-white/12 text-cream font-bold text-[14px] disabled:opacity-50 flex items-center justify-center gap-2"
              >
                <Mail size={15} strokeWidth={2.4} />
                {emailBusy
                  ? 'Please wait…'
                  : emailStep === 'enter'
                    ? 'Verify current email'
                    : emailStep === 'current'
                      ? 'Verify current code'
                      : 'Confirm new email'}
              </button>
            )}

            {emailStep === 'current' && (
              <div className="flex items-center justify-between text-[12.5px]">
                <button
                  type="button"
                  onClick={restartEmailChange}
                  disabled={emailBusy}
                  className="text-muted font-semibold disabled:opacity-50"
                >
                  Use a different email
                </button>
                <button
                  type="button"
                  onClick={() => requestCurrentEmailCode(pendingEmail)}
                  disabled={emailBusy}
                  className="text-purple-400 font-semibold disabled:opacity-50"
                >
                  Resend current code
                </button>
              </div>
            )}

            {emailStep === 'new' && (
              <button
                type="button"
                onClick={restartEmailChange}
                disabled={emailBusy}
                className="text-muted text-[12.5px] font-semibold disabled:opacity-50"
              >
                Restart verification
              </button>
            )}

            {emailStep === 'done' && (
              <button
                type="button"
                onClick={restartEmailChange}
                className="text-purple-400 text-[12.5px] font-semibold"
              >
                Change to another email
              </button>
            )}
          </div>

          <p className="text-subtle text-[11.5px] mt-2 leading-relaxed">
            First verify your current email, then verify the new address with a separate 6-digit code. Your email changes only after both checks succeed.
          </p>
        </div>
        {/* Login activity */}
        <div className="mb-6">
          <p className="text-purple-400 text-[10.5px] font-black tracking-[0.16em] uppercase mb-3">
            Login activity
          </p>
          {loginLoading ? (
            <p className="text-muted text-[12.5px]">Loading…</p>
          ) : loginEvents.length === 0 ? (
            <p className="text-muted text-[12.5px]">No sign-ins recorded yet.</p>
          ) : (
            <div className="flex flex-col">
              {loginEvents.map((e, i) => {
                const isMobile = /Android|iPhone|iPad|Mobi/i.test(e.userAgent || "")
                const Icon = isMobile ? Smartphone : Monitor
                const label = (() => {
                  const ua = e.userAgent || ""
                  if (/Android/i.test(ua)) return "Android device"
                  if (/iPhone|iPad/i.test(ua)) return "iOS device"
                  if (/Chrome/i.test(ua)) return "Chrome browser"
                  if (/Safari/i.test(ua)) return "Safari browser"
                  if (/Firefox/i.test(ua)) return "Firefox browser"
                  return "Unknown device"
                })()
                const when = (() => {
                  const d = new Date(e.createdAt)
                  const diff = Date.now() - d.getTime()
                  const mins = Math.floor(diff / 60000)
                  if (mins < 1) return "Just now"
                  if (mins < 60) return mins + "m ago"
                  const hrs = Math.floor(mins / 60)
                  if (hrs < 24) return hrs + "h ago"
                  const days = Math.floor(hrs / 24)
                  if (days < 7) return days + "d ago"
                  return d.toLocaleDateString([], { month: "short", day: "numeric" })
                })()
                return (
                  <div
                    key={e.id}
                    className="flex items-center gap-4 px-4 py-3 border-b border-white/6 last:border-b-0"
                  >
                    <Icon size={18} className="text-cream shrink-0" />
                    <div className="flex-1 min-w-0">
                      <p className="text-cream text-[14px] font-medium">{label}</p>
                      <p className="text-muted text-[12px]">{when}</p>
                    </div>
                    {i === 0 && (
                      <span className="text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 shrink-0">
                        Current
                      </span>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          <p className="text-subtle text-[11.5px] mt-2 leading-relaxed">
            If you see a sign-in you don't recognize, change your password immediately.
          </p>

          <button
            onClick={signOutOthers}
            disabled={signOutOthersBusy}
            className="mt-3 w-full h-11 rounded-full bg-white/[0.06] border border-white/10 text-cream font-bold text-[13.5px] disabled:opacity-50"
          >
            {signOutOthersBusy ? "Signing out…" : "Sign out of all other devices"}
          </button>
          {signOutMsg && (
            <p className="text-emerald-300 text-[12px] mt-2 text-center">{signOutMsg}</p>
          )}
        </div>

        {/* Danger Zone */}
        <div className="mb-6">
          <p className="text-purple-400 text-[10.5px] font-black tracking-[0.16em] uppercase mb-3">
            Danger zone
          </p>
          <button
            onClick={() => { tap('light'); setDeleteOpen(true) }}
            className="w-full flex items-center gap-4 px-4 py-3.5 text-left border-b border-danger/20 active:bg-red-500/[0.06]"
          >
            <span className="shrink-0">
              <Trash2 size={18} />
            </span>
            <span className="flex-1 font-semibold text-[14.5px]">Delete account</span>
            <ChevronRight size={18} className="text-subtle" />
          </button>
          <p className="text-subtle text-[11.5px] mt-2 leading-relaxed">
            Permanently deletes your profile, posts, reels, stories, and messages. This cannot be undone.
          </p>
        </div>

      </div>

      <DeleteAccountModal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onDeleted={() => nav('/', { replace: true })}
      />
    </div>
  )
}
