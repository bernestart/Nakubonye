const fs = require("fs"), path = require("path");
const files = [];
(function walk(d) {
  for (const f of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, f.name);
    if (f.isDirectory()) walk(p);
    else if (/\.(js|jsx|ts|tsx)$/.test(f.name)) files.push(p);
  }
})("src");

const byKey = {}, byFile = {}, unmatched = [];
let total = 0;
for (const f of files) {
  if (f === path.join("src", "lib", "supabase.js")) continue;
  const raw = fs.readFileSync(f, "utf8");
  if (!raw.includes("supabase")) continue;
  const s = raw.replace(/\s+/g, "");
  const re = /supabase\.(storage\.from|from|rpc|channel|removeChannel|removeAllChannels|auth\.\w+)\(([`'"]([^`'"]*))?/g;
  let m, n = 0;
  while ((m = re.exec(s))) {
    const kind = m[1] === "storage.from" ? "storage" : m[1];
    const key = kind + (m[3] !== undefined ? ":" + m[3] : "");
    byKey[key] = (byKey[key] || 0) + 1;
    n++;
  }
  if (n) { byFile[f] = n; total += n; } else unmatched.push(f);
}

const top = (o, k) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, k);
console.log("TOTAL " + total + " calls in " + Object.keys(byFile).length + " files");
console.log("\n--- by target (top 45) ---");
for (const [k, v] of top(byKey, 45)) console.log(String(v).padStart(4) + "  " + k);
console.log("\n--- by file (top 15) ---");
for (const [k, v] of top(byFile, 15)) console.log(String(v).padStart(4) + "  " + k);
console.log("\n--- mention supabase, no call matched (" + unmatched.length + ") ---");
unmatched.slice(0, 15).forEach(f => console.log("      " + f));
