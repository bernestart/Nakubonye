const fs = require('fs'), cp = require('child_process'), path = require('path');
const W = 'backend/_worker.js';
let w = fs.readFileSync(W, 'utf8');
const A = 'const data = await queryDatabase(insertQuery, [body.postId, body.userId, body.content, body.replyToId || null]);';
if (!w.includes(A)) { console.log('anchor not found (already applied?): no change made'); process.exit(0); }
if (w.split(A).length !== 2) { console.error('ANCHOR NOT UNIQUE: no change made'); process.exit(1); }
const B = 'const __me = await getSessionUser(request, env, url); if (!__me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors }); const data = await queryDatabase(insertQuery, [body.postId, String(__me.id), body.content, body.replyToId || null]);';
w = w.replace(A, () => B);
const tmp = path.join('scripts', '.worker-check.mjs');
fs.writeFileSync(tmp, w);
try { cp.execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); }
catch (e) { fs.unlinkSync(tmp); console.error('SYNTAX FAIL: no change made\n' + String(e.stderr || e.message).slice(0, 400)); process.exit(1); }
fs.unlinkSync(tmp);
fs.writeFileSync(W, w);
console.log('OK: POST /api/comments now uses the session user, body.userId ignored');
