const fs = require("fs");
const FILE = "backend/auth.js";
const dry = process.argv.includes("--dry-run");
let s = fs.readFileSync(FILE, "utf8");
const stop = (m) => { console.error("STOP: " + m + "; no changes made"); process.exit(1); };

const pi = s.indexOf("emailOTP({");
if (pi === -1) stop("emailOTP plugin not found");
const si = s.indexOf("sendVerificationOTP", pi);
if (si === -1) stop("sendVerificationOTP not found");
if (s.slice(pi, si).includes("verifyCurrentEmail")) stop("verifyCurrentEmail already set");

const anchor = "changeEmail: { enabled: true },";
const at = s.indexOf(anchor, pi);
if (at === -1 || at > si) stop("plugin changeEmail option not found inside emailOTP");
const ls = s.lastIndexOf("\n", at) + 1;
const indent = s.slice(ls).match(/^[ \t]*/)[0];
const le = s.indexOf("\n", at) + 1;

s = s.slice(0, ls) +
    indent + "changeEmail: { enabled: true, verifyCurrentEmail: true },\n" +
    s.slice(le);

if ((s.match(/verifyCurrentEmail: true/g) || []).length !== 1) stop("unexpected verifyCurrentEmail count");

if (dry) console.log("DRY RUN OK: would require a code sent to the current email before an email change.");
else { fs.writeFileSync(FILE, s); console.log("Updated " + FILE); }
