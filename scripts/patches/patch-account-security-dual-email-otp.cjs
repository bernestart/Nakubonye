const fs = require("fs");

const FILE = "src/screens/AccountSecurity.jsx";
const dry = process.argv.includes("--dry-run");
let s = fs.readFileSync(FILE, "utf8");

function stop(message) {
  console.error("STOP: " + message + "; no changes made");
  process.exit(1);
}

if (s.includes("requestCurrentEmailCode")) {
  stop("dual email verification already applied");
}

/* Replace the existing two-step email functions. */
const functionStart = s.indexOf("  async function requestEmailCode");
const functionEndMarker = "\n  function cancelEmailChange()";
const cancelStart = s.indexOf(functionEndMarker, functionStart);

if (functionStart === -1 || cancelStart === -1) {
  stop("existing email OTP functions not found");
}

const cancelEnd = s.indexOf("\n  }", cancelStart + functionEndMarker.length);

if (cancelEnd === -1) {
  stop("cancelEmailChange end not found");
}

const functionsEnd = cancelEnd + "\n  }".length;
const oldFunctions = s.slice(functionStart, functionsEnd);

if (
  !oldFunctions.includes("/api/auth/email-otp/request-email-change") ||
  !oldFunctions.includes("/api/auth/email-otp/change-email")
) {
  stop("existing email OTP function block has an unexpected shape");
}

const newFunctions = String.raw`  async function requestCurrentEmailCode(override) {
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
  }`;

s = s.slice(0, functionStart) + newFunctions + s.slice(functionsEnd);

/* Replace only the email form, leaving surrounding sections intact. */
const sectionStart = s.indexOf("{/* Email section */}");
const loginStart = s.indexOf("{/* Login activity */}", sectionStart);

if (sectionStart === -1 || loginStart === -1) {
  stop("email or login activity section marker not found");
}

const formStart = s.indexOf(
  '<div className="flex flex-col gap-3 py-4 border-b border-white/6">',
  sectionStart
);

if (formStart === -1 || formStart > loginStart) {
  stop("email form start not found");
}

const formLineStart = s.lastIndexOf("\n", formStart) + 1;
const helpTextStart = s.indexOf(
  '<p className="text-subtle text-[11.5px] mt-2 leading-relaxed">',
  formStart
);

if (helpTextStart === -1 || helpTextStart > loginStart) {
  stop("email help text not found");
}

const helpTextEnd = s.indexOf("</p>", helpTextStart);

if (helpTextEnd === -1) {
  stop("email help text end not found");
}

const replacementEnd = helpTextEnd + "</p>".length;
const oldJsx = s.slice(formLineStart, replacementEnd);

if (
  !oldJsx.includes("requestEmailCode") ||
  !oldJsx.includes("confirmEmailCode")
) {
  stop("existing two-step email JSX has an unexpected shape");
}

const inputClass =
  "w-full bg-elevated border border-white/10 rounded-xl px-4 py-3 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500 disabled:opacity-50";

const newJsx = String.raw`          <div className="flex flex-col gap-3 py-4 border-b border-white/6">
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
                  className="INPUT_CLASS"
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
                  className="INPUT_CLASS tracking-[0.3em]"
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
          </p>`.split("INPUT_CLASS").join(inputClass);

s = s.slice(0, formLineStart) + newJsx + s.slice(replacementEnd);

/* Safety checks. */
const required = [
  'type: "email-verification"',
  'otp: code',
  "requestCurrentEmailCode",
  "verifyCurrentEmailCode",
  "confirmNewEmailCode"
];

for (const value of required) {
  if (!s.includes(value)) stop("required dual-verification code missing: " + value);
}

const forbidden = [
  "requestEmailCode",
  "confirmEmailCode",
  "cancelEmailChange",
  "Click the link"
];

for (const value of forbidden) {
  if (s.includes(value)) stop("old email flow reference remains: " + value);
}

if (dry) {
  console.log(
    "DRY RUN OK: would require current-email OTP, then new-email OTP. No files written."
  );
} else {
  fs.writeFileSync(FILE, s);
  console.log("Updated " + FILE);
}
