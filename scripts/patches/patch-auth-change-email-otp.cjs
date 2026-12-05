const fs = require("fs");
const FILE = "backend/auth.js";
const dry = process.argv.includes("--dry-run");
let s = fs.readFileSync(FILE, "utf8");
const stop = (m) => { console.error("STOP: " + m + "; no changes made"); process.exit(1); };

const pi = s.indexOf("emailOTP({");
if (pi === -1) stop("emailOTP plugin not found");
const si = s.indexOf("sendVerificationOTP", pi);
if (si === -1) stop("sendVerificationOTP not found inside plugin");
const pluginHead = s.slice(pi, si);
if (pluginHead.includes("changeEmail")) stop("emailOTP already has changeEmail");

const anchor = "sendVerificationOnSignUp: false,";
const line = s.lastIndexOf("\n", s.indexOf(anchor, pi)) + 1;
if (s.indexOf(anchor, pi) === -1 || s.indexOf(anchor, pi) > si) stop("sendVerificationOnSignUp not inside plugin");
const indent = s.slice(line).match(/^[ \t]*/)[0];
const end = s.indexOf("\n", s.indexOf(anchor, pi)) + 1;
s = s.slice(0, end) + indent + "changeEmail: { enabled: true },\n" + s.slice(end);

const pr = 'const purpose = type === "sign-in"';
if (!s.includes("email change")) {
  const p = s.indexOf(pr);
  if (p === -1) stop("purpose line not found");
  const ls = s.lastIndexOf("\n", p) + 1;
  const le = s.indexOf("\n", p) + 1;
  const ind2 = s.slice(ls).match(/^[ \t]*/)[0];
  s = s.slice(0, ls) + ind2 + 'const purpose = type === "sign-in" ? "login" : type === "forget-password" ? "password reset" : type === "change-email" ? "email change" : "verification";\n' + s.slice(le);
}

if (dry) console.log("DRY RUN OK: would add changeEmail to emailOTP and label change-email codes.");
else { fs.writeFileSync(FILE, s); console.log("Updated " + FILE); }
