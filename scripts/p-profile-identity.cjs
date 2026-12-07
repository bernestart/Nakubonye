const fs = require('fs'), cp = require('child_process'), path = require('path');
const W = 'backend/_worker.js';
let w = fs.readFileSync(W, 'utf8');
if (w.includes('__pme') && w.includes('__sme')) { console.log('already applied'); process.exit(0); }
const U = 'return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });';
function one(a) { const n = w.split(a).length - 1; if (n !== 1) { console.error('ANCHOR FAIL (' + n + 'x): ' + a.slice(0, 70) + ' - no change made'); process.exit(1); } }
// photos route
const P1 = "const { action, myId, photoId, storagePath, isPrimary } = await request.json();";
const P2 = "await queryDatabase(`DELETE FROM photos WHERE storage_path = $1`, [storagePath]);";
const P3 = "else if (action === 'buy_slot') {";
[P1, P2, P3].forEach(one);
w = w.replace(P1, () => "const { action, photoId, storagePath, isPrimary } = await request.json(); const __pme = await getSessionUser(request, env, url); if (!__pme) " + U + " const myId = String(__pme.id);");
w = w.replace(P2, () => "await queryDatabase(`DELETE FROM photos WHERE storage_path = $1 AND user_id = $2::uuid`, [storagePath, myId]);");
w = w.replace(P3, () => "else if (action === 'buy_slot_disabled') {");
// edit/save route
const R = 'path === "/api/profile/edit/save"';
const ri = w.indexOf(R);
if (ri < 0 || w.indexOf(R, ri + 1) >= 0) { console.error('SAVE ROUTE ANCHOR FAIL - no change made'); process.exit(1); }
const seg = w.slice(ri, ri + 700);
const m = seg.match(/const b = await request\.json\(\);/);
if (!m) { console.error('SAVE BODY ANCHOR FAIL - no change made'); process.exit(1); }
const at = ri + m.index + m[0].length;
w = w.slice(0, at) + " const __sme = await getSessionUser(request, env, url); if (!__sme) " + U + " b.myId = String(__sme.id);" + w.slice(at);
const tmp = path.join('scripts', '.worker-check.mjs');
fs.writeFileSync(tmp, w);
try { cp.execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); }
catch (e) { fs.unlinkSync(tmp); console.error('SYNTAX FAIL: no change made\n' + String(e.stderr || e.message).slice(0, 400)); process.exit(1); }
fs.unlinkSync(tmp);
fs.writeFileSync(W, w);
console.log('OK: profile photos + edit/save now use the session user; buy_slot disabled');
