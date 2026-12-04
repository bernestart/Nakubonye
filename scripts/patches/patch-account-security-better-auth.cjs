const fs = require("fs");
const FILE = "src/screens/AccountSecurity.jsx";
const dry = process.argv.includes("--dry-run");
let s = fs.readFileSync(FILE, "utf8");

function replaceOnce(find, replace, name) {
  const n = s.split(find).length - 1;
  if (n !== 1) {
    console.error("STOP: expected 1 occurrence for " + name + ", found " + n);
    process.exit(1);
  }
  s = s.replace(find, () => replace);
}

// Locate an `async function NAME() {` block and its matching `}` at the same indent.
function replaceFunction(name, bodyLines) {
  const lines = s.split("\n");
  const startRe = new RegExp("async function " + name + "\\(\\) \\{");
  const hits = [];
  lines.forEach((l, i) => { if (startRe.test(l)) hits.push(i); });
  if (hits.length !== 1) {
    console.error("STOP: expected 1 declaration of " + name + ", found " + hits.length);
    process.exit(1);
  }
  const startIdx = hits[0];
  const startIndent = (lines[startIdx].match(/^[ \t]*/) || [""])[0];
  const closing = startIndent + "}";
  let endIdx = -1;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (lines[i].replace(/\s+$/, "") === closing) { endIdx = i; break; }
  }
  if (endIdx === -1) {
    console.error("STOP: could not find closing brace for " + name + " at indent [" + startIndent + "]");
    process.exit(1);
  }
  const block = [startIndent + "async function " + name + "() {"];
  for (const l of bodyLines) block.push(l ? startIndent + l : "");
  block.push(startIndent + "}");
  lines.splice(startIdx, endIdx - startIdx + 1, ...block);
  s = lines.join("\n");
}

// 1. Imports
replaceOnce(
  "import { supabase } from '../lib/supabase'\nimport { useAuth } from '../lib/auth'",
  "import { useAuth } from '../lib/auth'\nimport { API_BASE_URL } from '../lib/api'",
  "imports"
);

// 2. Remove emailPw state
{
  const re = /^[ \t]*const \[emailPw, setEmailPw\] = useState\([^\n]*\)[ \t]*\n/m;
  if (!s.match(re)) { console.error("STOP: could not find emailPw state"); process.exit(1); }
  s = s.replace(re, "");
}

// 3. Add authRequest helper before the first useEffect
replaceOnce(
  "  useEffect(() => {",
  `  async function authRequest(path, options = {}) {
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

  useEffect(() => {`,
  "first useEffect anchor"
);

// 4. Login events effect — literal (proven to match)
const oldEffect = `  useEffect(() => {
    const uid = session?.user?.id
    if (!uid) return
    let cancelled = false
    ;(async () => {
      try {
        const { data } = await supabase
          .from("login_events")
          .select("id, user_agent, device_hint, method, created_at")
          .eq("user_id", uid)
          .order("created_at", { ascending: false })
          .limit(8)
        if (!cancelled) setLoginEvents(data || [])
      } catch (e) { console.warn("login events load failed", e) }
      finally { if (!cancelled) setLoginLoading(false) }
    })()
    return () => { cancelled = true }
  }, [session?.user?.id])
`;
const newEffect = `  useEffect(() => {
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
`;
replaceOnce(oldEffect, newEffect, "login events effect");

// 5. signOutOthers — literal (proven to match)
const oldSignOutOthers = `  async function signOutOthers() {
    if (signOutOthersBusy) return
    if (!confirm("Sign out of all other devices? You'll stay signed in here.")) return
    setSignOutOthersBusy(true); setSignOutMsg(""); tap("light")
    try {
      const { error } = await supabase.auth.signOut({ scope: "others" })
      if (error) {
        setSignOutMsg(error.message)
      } else {
        // Mark all other sessions as inactive
        const uid = session?.user?.id
        const sid = session?.access_token ? String(session.access_token).slice(-20) : null
        if (uid) {
          await supabase.from("login_events")
            .update({ is_active: false })
            .eq("user_id", uid)
            .neq("session_id", sid || "")
        }
        setSignOutMsg("Signed out of all other devices")
      }
    } catch (e) {
      setSignOutMsg(e.message || String(e))
    }
    setSignOutOthersBusy(false)
  }
`;
const newSignOutOthers = `  async function signOutOthers() {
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
`;
replaceOnce(oldSignOutOthers, newSignOutOthers, "signOutOthers");

// 6. changePassword — regex (whitespace-flexible)
replaceFunction("changePassword", [
  "  setPwErr(''); setPwOk(false)",
  "  if (!currentPw) { setPwErr('Enter your current password'); return }",
  "  if (newPw.length < 6) { setPwErr('New password must be at least 6 characters'); return }",
  "  if (newPw !== confirmPw) { setPwErr('Passwords do not match'); return }",
  "  if (!session?.user?.email) { setPwErr('Session expired. Please log in again.'); return }",
  "  setPwBusy(true); tap('light')",
  "  try {",
  "    await authRequest(\"/api/auth/change-password\", {",
  "      method: \"POST\",",
  "      body: JSON.stringify({",
  "        currentPassword: currentPw,",
  "        newPassword: newPw,",
  "        revokeOtherSessions: false",
  "      })",
  "    })",
  "    setPwOk(true); setCurrentPw(''); setNewPw(''); setConfirmPw('')",
  "    setTimeout(() => setPwOk(false), 3000)",
  "  } catch (e) {",
  "    setPwErr(e.message || String(e))",
  "  } finally {",
  "    setPwBusy(false)",
  "  }",
]);

// 7. changeEmail — regex (whitespace-flexible)
replaceFunction("changeEmail", [
  "  setEmailErr(''); setEmailOk(false)",
  "  const em = newEmail.trim().toLowerCase()",
  "  if (!em.includes('@')) { setEmailErr('Enter a valid email'); return }",
  "  if (em === (session?.user?.email || '').toLowerCase()) { setEmailErr('That is already your email'); return }",
  "  if (!session?.user?.email) { setEmailErr('Session expired. Please log in again.'); return }",
  "  setEmailBusy(true); tap('light')",
  "  try {",
  "    await authRequest(\"/api/auth/change-email\", {",
  "      method: \"POST\",",
  "      body: JSON.stringify({",
  "        newEmail: em,",
  "        callbackURL: window.location.origin + \"/settings/security\"",
  "      })",
  "    })",
  "    setEmailOk(true); setNewEmail('')",
  "  } catch (e) {",
  "    setEmailErr(e.message || String(e))",
  "  } finally {",
  "    setEmailBusy(false)",
  "  }",
]);

// 8. Remove emailPw JSX block
{
  const re = /[ \t]*<div>\s*<label[^>]*>Confirm with your password<\/label>[\s\S]*?<\/div>[ \t]*\n/;
  const matches = s.match(new RegExp(re.source, "g"));
  if (!matches || matches.length !== 1) {
    console.error("STOP: expected 1 emailPw JSX block, found " + (matches ? matches.length : 0));
    process.exit(1);
  }
  s = s.replace(re, "");
}

// 9. Rename Better Auth session fields in the render
s = s.replace(/e\.user_agent/g, "e.userAgent");
s = s.replace(/new Date\(e\.created_at\)/g, "new Date(e.createdAt)");

// 10. Safety
if (s.includes("supabase.auth")) { console.error("STOP: leftover supabase.auth"); process.exit(1); }
if (s.includes("emailPw") || s.includes("setEmailPw")) { console.error("STOP: leftover emailPw"); process.exit(1); }

if (dry) {
  console.log("DRY RUN OK: AccountSecurity.jsx can be patched.");
  console.log("Would replace: imports, authRequest helper, login effect, signOutOthers, changePassword, changeEmail, emailPw JSX.");
} else {
  fs.writeFileSync(FILE, s);
  console.log("Updated " + FILE);
}
