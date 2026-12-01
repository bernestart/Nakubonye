import fs from 'node:fs';
import path from 'node:path';
const DRY = process.argv.includes('--dry-run');
const DEAD = ['src/components/ForgotPasswordModal.jsx', 'src/screens/ResetPassword.jsx'];
const APP = 'src/App.jsx';
const ANCHORS = [
  "const ResetPassword = lazy(() => import('./screens/ResetPassword'));",
  '<Route path="/reset-password" element={<ResetPassword />} />',
];

// Safety check: nothing else may link to /reset-password
function walk(d, out = []) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(jsx?|tsx?)$/.test(e.name)) out.push(p);
  }
  return out;
}
const hits = [];
for (const f of walk('src')) {
  if (DEAD.includes(f)) continue;
  fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
    if (l.includes('/reset-password') && !l.includes('email-otp/reset-password') && !l.includes('<Route path="/reset-password"'))
      hits.push(`${f}:${i + 1}: ${l.trim()}`);
  });
}
if (hits.length) { console.error('ABORT, still linked:\n' + hits.join('\n')); process.exit(1); }

// Remove import + route from App.jsx (each must appear exactly once)
let lines = fs.readFileSync(APP, 'utf8').split('\n');
for (const a of ANCHORS) {
  const n = lines.filter(l => l.trim() === a).length;
  if (n !== 1) { console.error(`ABORT, anchor found ${n} times: ${a}`); process.exit(1); }
  lines = lines.filter(l => l.trim() !== a);
}
if (lines.join('\n').includes('ResetPassword')) { console.error('ABORT, ResetPassword still referenced in App.jsx'); process.exit(1); }

for (const f of DEAD) if (!fs.existsSync(f)) { console.error('ABORT, missing ' + f); process.exit(1); }

if (DRY) {
  console.log('DRY RUN OK: would remove 2 lines from App.jsx and delete:\n  ' + DEAD.join('\n  '));
} else {
  fs.writeFileSync(APP, lines.join('\n'));
  DEAD.forEach(f => fs.unlinkSync(f));
  console.log('APPLIED: App.jsx patched, deleted:\n  ' + DEAD.join('\n  '));
}
