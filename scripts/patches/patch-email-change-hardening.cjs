const fs = require("fs");
const dry = process.argv.includes("--dry-run");
const stop = (m) => { console.error("STOP: " + m + "; no changes made"); process.exit(1); };

// ---------- 1. backend/auth.js: disable core link-based change-email ----------
const AUTH = "backend/auth.js";
let a = fs.readFileSync(AUTH, "utf8");
const coreOld = "changeEmail: { enabled: true }";
const coreCount = a.split(coreOld).length - 1;
if (coreCount !== 1) stop("core changeEmail anchor count is " + coreCount);
if (!a.includes("changeEmail: { enabled: true, verifyCurrentEmail: true },")) stop("plugin changeEmail with verifyCurrentEmail not found");
a = a.replace(coreOld, "changeEmail: { enabled: false }");

// ---------- 2. backend/_worker.js: alert the OLD email after a verified change ----------
const WORKER = "backend/_worker.js";
let w = fs.readFileSync(WORKER, "utf8");
if (w.includes("[email-change-alert]")) stop("alert already added");
const anchor = "const res = await auth.handler(request);";
const n = w.split(anchor).length - 1;
if (n !== 1) stop("auth.handler anchor count is " + n);
const at = w.indexOf(anchor);
const mount = w.lastIndexOf('if (path.startsWith("/api/auth/"))', at);
if (mount === -1 || at - mount > 300) stop("anchor is not inside the Better Auth mount");
const ls = w.lastIndexOf("\n", at) + 1;
const le = w.indexOf("\n", at) + 1;
const indent = w.slice(ls).match(/^[ \t]*/)[0];

const block = String.raw`// [email-change-alert] Old email is read from the authenticated session, never the request body.
const isEmailChange = path === "/api/auth/email-otp/change-email" && request.method === "POST";
let oldEmail = null;
if (isEmailChange) {
  try {
    const before = await auth.api.getSession({ headers: request.headers });
    oldEmail = before && before.user ? before.user.email : null;
  } catch (e) { console.warn("[email-change-alert] session lookup failed", e && e.message); }
}
const res = await auth.handler(request);
if (isEmailChange && oldEmail && res.ok && env.BREVO_API_KEY && env.BREVO_SENDER_EMAIL) {
  try {
    const result = await res.clone().json().catch(() => null);
    if (result && result.success === true) {
      const when = new Date().toUTCString();
      const ip = request.headers.get("cf-connecting-ip") || "unknown";
      const device = (request.headers.get("user-agent") || "unknown device").slice(0, 120);
      const r = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "accept": "application/json" },
        body: JSON.stringify({
          sender: { name: "Nakubonye", email: env.BREVO_SENDER_EMAIL },
          to: [{ email: oldEmail }],
          subject: "Your Nakubonye email was changed",
          textContent: "The email on your Nakubonye account was changed from " + oldEmail + " to a new address on " + when + ".\n\nDevice: " + device + "\nIP address: " + ip + "\n\nIf this was you, you can ignore this email.\n\nIf this was not you, someone may have access to your account. Reset your password from the Nakubonye login screen, then sign out of all other devices in Settings > Security.\n\nNakubonye"
        })
      });
      if (!r.ok) console.error("[email-change-alert] Brevo error " + r.status);
    }
  } catch (e) { console.error("[email-change-alert] failed", e && e.message); }
}`;
const out = block.split("\n").map(l => (l ? indent + l : l)).join("\n") + "\n";
w = w.slice(0, ls) + out + w.slice(le);
if ((w.match(/await auth\.handler\(request\)/g) || []).length !== 1) stop("handler call count changed");

if (dry) {
  console.log("DRY RUN OK: core link change-email would be disabled and old-email alert added. No files written.");
} else {
  fs.writeFileSync(AUTH, a);
  fs.writeFileSync(WORKER, w);
  console.log("Updated " + AUTH + " and " + WORKER);
}
