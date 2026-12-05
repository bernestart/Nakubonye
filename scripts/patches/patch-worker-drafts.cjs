const fs = require("fs");
const FILE = "backend/_worker.js";
const ROUTES = "scripts/patches/drafts-routes.txt";
const dry = process.argv.includes("--dry-run");
const stop = (m) => { console.error("STOP: " + m + "; no changes made"); process.exit(1); };

let w = fs.readFileSync(FILE, "utf8");
const routes = fs.readFileSync(ROUTES, "utf8");
if (w.includes("WAVE-1: drafts routes")) stop("drafts routes already present");
if (!routes.includes("WAVE-1: drafts routes")) stop("routes file looks wrong");

const anchor = "// 20. POST /api/user-settings/init";
const n = w.split(anchor).length - 1;
if (n !== 1) stop("user-settings anchor count is " + n);
const at = w.indexOf(anchor);
const lineStart = w.lastIndexOf("\n", at) + 1;
w = w.slice(0, lineStart) + routes + w.slice(lineStart);

if ((w.match(/WAVE-1: drafts routes/g) || []).length !== 1) stop("insert count wrong");

if (dry) console.log("DRY RUN OK: drafts routes would be inserted before /api/user-settings/init. No files written.");
else { fs.writeFileSync(FILE, w); console.log("Updated " + FILE); }
