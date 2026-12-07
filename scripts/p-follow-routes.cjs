const fs = require('fs'), cp = require('child_process'), path = require('path');
const F = 'backend/_worker.js';
const src = fs.readFileSync(F, 'utf8');
if (src.includes('"/api/follow/status"')) { console.log('already applied'); process.exit(0); }
const BLOCK = `      // ===== FOLLOW (BFF): status / follow / unfollow. Session identity only, blocks enforced, notification created server-side.
      if (path === "/api/follow" || path === "/api/follow/status") {
        const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { ...cors, "Content-Type": "application/json" } });
        const me = await getSessionUser(request, env, url);
        if (!me) return J({ success: false, error: "UNAUTHENTICATED" }, 401);
        const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        try {
          let target = url.searchParams.get("user");
          if (request.method === "POST") { const b = await request.json().catch(() => ({})); target = b.userId; }
          target = String(target || "");
          if (!UUID.test(target)) return J({ success: false, error: "BAD_USER" }, 400);
          const myId = String(me.id);
          if (target === myId) return J({ success: false, error: "SELF" }, 400);
          if (path === "/api/follow/status" && request.method === "GET") {
            const r = await queryDatabase("SELECT EXISTS(SELECT 1 FROM follows WHERE follower_id = $1::uuid AND following_id = $2::uuid) AS following, EXISTS(SELECT 1 FROM follows WHERE follower_id = $2::uuid AND following_id = $1::uuid) AS followed_by", [myId, target]);
            return J({ success: true, following: !!r.rows[0].following, followedBy: !!r.rows[0].followed_by });
          }
          if (path === "/api/follow" && request.method === "DELETE") {
            await queryDatabase("DELETE FROM follows WHERE follower_id = $1::uuid AND following_id = $2::uuid", [myId, target]);
            return J({ success: true, following: false });
          }
          if (path === "/api/follow" && request.method === "POST") {
            const bl = await queryDatabase("SELECT 1 FROM blocks WHERE (blocker_id = $1::uuid AND blocked_id = $2::uuid) OR (blocker_id = $2::uuid AND blocked_id = $1::uuid) LIMIT 1", [myId, target]);
            if (bl.rows.length) return J({ success: false, error: "FORBIDDEN" }, 403);
            const ex = await queryDatabase("SELECT 1 FROM profiles WHERE id = $1::uuid LIMIT 1", [target]);
            if (!ex.rows.length) return J({ success: false, error: "USER_NOT_FOUND" }, 404);
            const ins = await queryDatabase("INSERT INTO follows (follower_id, following_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING RETURNING follower_id", [myId, target]);
            if (ins.rows.length) {
              try { await queryDatabase("INSERT INTO notifications (user_id, actor_id, type, ref_id, ref_type, body) VALUES ($1::uuid, $2::uuid, 'follow', $2::uuid, 'profile', 'started following you')", [target, myId]); } catch (e) { console.warn("follow notify failed", e.message); }
            }
            return J({ success: true, following: true });
          }
          return J({ success: false, error: "METHOD_NOT_ALLOWED" }, 405);
        } catch (e) {
          return J({ success: false, error: "SERVER_ERROR" }, 500);
        }
      }

`;
const A = '// 6) GET /api/profiles/mentions';
const i = src.indexOf(A);
if (i < 0 || src.indexOf(A, i + 1) >= 0) { console.error('ANCHOR FAIL: no change made'); process.exit(1); }
const ls = src.lastIndexOf('\n', i) + 1;
const out = src.slice(0, ls) + BLOCK + src.slice(ls);
const tmp = path.join('scripts', '.worker-check.mjs');
fs.writeFileSync(tmp, out);
try { cp.execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); }
catch (e) { fs.unlinkSync(tmp); console.error('SYNTAX FAIL: no change made\n' + String(e.stderr || e.message).slice(0, 400)); process.exit(1); }
fs.unlinkSync(tmp);
fs.writeFileSync(F, out);
console.log('OK: follow routes added to ' + F);
