const fs = require("fs");
const FILE = "src/screens/AccountSecurity.jsx";
const dry = process.argv.includes("--dry-run");
let s = fs.readFileSync(FILE, "utf8");

const old = "if (newPw.length < 6) { setPwErr('New password must be at least 6 characters'); return }";
const neu = "if (newPw.length < 8) { setPwErr('New password must be at least 8 characters'); return }";
const n = s.split(old).length - 1;
if (n !== 1) { console.error("STOP: anchor not unique (" + n + ")"); process.exit(1); }
s = s.replace(old, neu);

if (dry) { console.log("DRY RUN OK: would raise min password length to 8. No files written."); }
else { fs.writeFileSync(FILE, s); console.log("Updated " + FILE); }
