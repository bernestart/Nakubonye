const fs = require("fs");
const FILE = "src/screens/AccountSecurity.jsx";
const dry = process.argv.includes("--dry-run");
let s = fs.readFileSync(FILE, "utf8");
const stop = (m) => { console.error("STOP: " + m + "; no changes made"); process.exit(1); };

if (s.includes("requestEmailCode")) stop("email OTP form already applied");

// 1. New state after emailOk
const stRe = /^([ \t]*)const \[emailOk, setEmailOk\] = useState\(false\)[ \t]*\r?\n/m;
if (!stRe.test(s)) stop("emailOk state not found");
s = s.replace(stRe, (m, ind) => m +
  ind + "const [emailStep, setEmailStep] = useState('enter')\n" +
  ind + "const [emailCode, setEmailCode] = useState('')\n" +
  ind + "const [pendingEmail, setPendingEmail] = useState('')\n");

// 2. Replace changeEmail() function
const fm = s.match(/^[ \t]*async function changeEmail\(\) \{/m);
if (!fm) stop("changeEmail function not found");
const a = s.lastIndexOf("\n", fm.index) + 1;
const em = s.slice(a).match(/\r?\n  \}[ \t]*(?=\r?\n)/);
if (!em) stop("end of changeEmail not found");
const b = a + em.index + em[0].length;
if (!s.slice(a, b).includes("/api/auth/change-email")) stop("changeEmail body unexpected");

const fns = String.raw`  async function requestEmailCode(override) {
    setEmailErr(''); setEmailOk(false)
    const em = (typeof override === 'string' ? override : newEmail).trim().toLowerCase()
    if (!em.includes('@')) { setEmailErr('Enter a valid email'); return }
    if (em === (session?.user?.email || '').toLowerCase()) { setEmailErr('That is already your email'); return }
    if (!session?.user?.email) { setEmailErr('Session expired. Please log in again.'); return }
    setEmailBusy(true); tap('light')
    try {
      await authRequest("/api/auth/email-otp/request-email-change", {
        method: "POST",
        body: JSON.stringify({ newEmail: em })
      })
      setPendingEmail(em); setEmailCode(''); setEmailStep('code')
    } catch (e) {
      setEmailErr(e.message || String(e))
    } finally {
      setEmailBusy(false)
    }
  }

  async function confirmEmailCode() {
    setEmailErr('')
    const code = emailCode.trim()
    if (!/^\d{6}$/.test(code)) { setEmailErr('Enter the 6-digit code'); return }
    setEmailBusy(true); tap('light')
    try {
      await authRequest("/api/auth/email-otp/change-email", {
        method: "POST",
        body: JSON.stringify({ newEmail: pendingEmail, otp: code })
      })
      setEmailOk(true); setEmailStep('enter'); setNewEmail(''); setEmailCode('')
    } catch (e) {
      setEmailErr(/invalid|expired|otp/i.test(e.message || "") ? 'Wrong or expired code. Try again or resend.' : (e.message || String(e)))
    } finally {
      setEmailBusy(false)
    }
  }

  function cancelEmailChange() {
    setEmailStep('enter'); setEmailCode(''); setEmailErr('')
  }`;
s = s.slice(0, a) + fns + s.slice(b);

// 3. Replace the email form JSX
const es = s.indexOf("{/* Email section */}");
if (es === -1) stop("Email section comment not found");
const ds = s.indexOf('<div className="flex flex-col gap-3 py-4 border-b border-white/6">', es);
const la = s.indexOf("Login activity", es);
if (ds === -1 || ds > la) stop("email form div not found");
const ls = s.lastIndexOf("\n", ds) + 1;
const pe = s.indexOf("current email stays active", ds);
if (pe === -1 || pe > la) stop("email help text not found");
const pEnd = s.indexOf("</p>", pe) + 4;
const oldJsx = s.slice(ls, pEnd);
if (!oldJsx.includes("onClick={changeEmail}") || oldJsx.includes("Login activity")) stop("email JSX shape unexpected");

const inputCls = "w-full bg-elevated border border-white/10 rounded-xl px-4 py-3 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500 disabled:opacity-50";
const jsx = String.raw`          <div className="flex flex-col gap-3 py-4 border-b border-white/6">
            {emailStep === 'enter' ? (
              <div>
                <label className="block text-muted text-[12px] font-semibold mb-1.5">New email</label>
                <input
                  type="email"
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="you@example.com"
                  autoComplete="email"
                  disabled={emailBusy}
                  className="INPUTCLS"
                />
              </div>
            ) : (
              <div>
                <label className="block text-muted text-[12px] font-semibold mb-1.5">6-digit code sent to {pendingEmail}</label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={emailCode}
                  onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="123456"
                  disabled={emailBusy}
                  className="INPUTCLS tracking-[0.3em]"
                />
              </div>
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
                <span>Your email is now <strong>{pendingEmail}</strong>.</span>
              </div>
            )}

            <button
              type="button"
              onClick={emailStep === 'enter' ? requestEmailCode : confirmEmailCode}
              disabled={emailBusy}
              className="w-full h-11 rounded-full bg-white/[0.06] border border-white/12 text-cream font-bold text-[14px] disabled:opacity-50 flex items-center justify-center gap-2"
            >
              <Mail size={15} strokeWidth={2.4} />
              {emailBusy ? 'Please wait…' : emailStep === 'enter' ? 'Send code' : 'Confirm code'}
            </button>

            {emailStep === 'code' && (
              <div className="flex items-center justify-between text-[12.5px]">
                <button type="button" onClick={cancelEmailChange} disabled={emailBusy} className="text-muted font-semibold disabled:opacity-50">
                  Use a different email
                </button>
                <button type="button" onClick={() => requestEmailCode(pendingEmail)} disabled={emailBusy} className="text-purple-400 font-semibold disabled:opacity-50">
                  Resend code
                </button>
              </div>
            )}
          </div>

          <p className="text-subtle text-[11.5px] mt-2 leading-relaxed">
            We'll send a 6-digit code to the new address. Your current email stays active until you enter it.
          </p>`.split("INPUTCLS").join(inputCls);
s = s.slice(0, ls) + jsx + s.slice(pEnd);

// Final checks
if (s.includes('"/api/auth/change-email"')) stop("old link route still referenced");
if (s.includes("changeEmail}")) stop("old changeEmail handler still referenced");
if (s.includes("Click the link")) stop("old link text still present");

if (dry) console.log("DRY RUN OK: email section would switch to 6-digit codes. No files written.");
else { fs.writeFileSync(FILE, s); console.log("Updated " + FILE); }
