const fs = require('fs'), cp = require('child_process'), path = require('path');
const W = 'backend/_worker.js';
let w = fs.readFileSync(W, 'utf8');
if (w.includes('MOVED_USE_POST_COMMENTS')) { console.log('already applied'); process.exit(0); }
const R = w.lastIndexOf('if (path === "/api/comments") {');
if (R < 0) { console.error('ROUTE ANCHOR FAIL: no change made'); process.exit(1); }
const G = 'if (request.method === "GET") {';
const g = w.indexOf(G, R);
const seg = g < 0 ? '' : w.slice(R, g);
if (g < 0 || g - R > 2500 || !seg.includes('INSERT INTO user_post_comments')) { console.error('GET ANCHOR FAIL: not the old route, no change made'); process.exit(1); }
const ins = G + ' return new Response(JSON.stringify({ success: false, error: "MOVED_USE_POST_COMMENTS" }), { status: 410, headers: { ...cors, "Content-Type": "application/json" } });';
w = w.slice(0, g) + ins + w.slice(g + G.length);
const tmp = path.join('scripts', '.worker-check.mjs');
fs.writeFileSync(tmp, w);
try { cp.execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); }
catch (e) { fs.unlinkSync(tmp); console.error('SYNTAX FAIL: no change made\n' + String(e.stderr || e.message).slice(0, 400)); process.exit(1); }
fs.unlinkSync(tmp);
fs.writeFileSync(W, w);
console.log('OK: old GET /api/comments now returns 410');
