const fs = require('fs'), cp = require('child_process'), path = require('path');
const W = 'backend/_worker.js', C = 'src/components/MutualConnections.jsx';
let w = fs.readFileSync(W, 'utf8'), c = fs.readFileSync(C, 'utf8');
if (w.includes('"/api/mutual"') && !c.includes('supabase.from')) { console.log('already applied'); process.exit(0); }

const BLOCK = `      // ===== MUTUAL (BFF): mutual follows + shared communities + shared interests in one call. Session identity, blocks enforced.
      if (path === "/api/mutual" && request.method === "GET") {
        const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { ...cors, "Content-Type": "application/json" } });
        const me = await getSessionUser(request, env, url);
        if (!me) return J({ success: false, error: "UNAUTHENTICATED" }, 401);
        const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        try {
          const target = String(url.searchParams.get("user") || "");
          if (!UUID.test(target)) return J({ success: false, error: "BAD_USER" }, 400);
          const myId = String(me.id);
          if (target === myId) return J({ success: true, mutuals: [], communities: [], interests: [] });
          const bl = await queryDatabase("SELECT 1 FROM blocks WHERE (blocker_id = $1::uuid AND blocked_id = $2::uuid) OR (blocker_id = $2::uuid AND blocked_id = $1::uuid) LIMIT 1", [myId, target]);
          if (bl.rows.length) return J({ success: true, mutuals: [], communities: [], interests: [] });
          const [m, cm, it] = await Promise.all([
            queryDatabase("SELECT p.id, p.display_name, p.username, p.is_verified, (SELECT ph.storage_path FROM profile_photos ph WHERE ph.user_id = p.id ORDER BY ph.is_primary DESC NULLS LAST, ph.display_order ASC NULLS LAST LIMIT 1) AS photo FROM follows a JOIN follows b ON b.following_id = a.following_id JOIN profiles p ON p.id = a.following_id WHERE a.follower_id = $1::uuid AND b.follower_id = $2::uuid AND a.following_id <> $1::uuid AND a.following_id <> $2::uuid AND NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.blocker_id = $1::uuid AND x.blocked_id = p.id) OR (x.blocker_id = p.id AND x.blocked_id = $1::uuid)) LIMIT 12", [myId, target]),
            queryDatabase("SELECT c.id, c.slug, c.name, c.emoji, c.cover_color FROM community_memberships m1 JOIN community_memberships m2 ON m2.community_id = m1.community_id JOIN communities c ON c.id = m1.community_id WHERE m1.user_id = $1::uuid AND m2.user_id = $2::uuid LIMIT 50", [myId, target]),
            queryDatabase("SELECT i.id, i.name FROM profile_interests a JOIN profile_interests b ON b.interest_id = a.interest_id JOIN interests i ON i.id = a.interest_id WHERE a.profile_id = $1::uuid AND b.profile_id = $2::uuid LIMIT 50", [myId, target]),
          ]);
          return J({ success: true, mutuals: m.rows, communities: cm.rows, interests: it.rows });
        } catch (e) {
          console.error("mutual failed", e.message);
          return J({ success: false, error: "SERVER_ERROR" }, 500);
        }
      }

`;
const WA = '      // ===== FOLLOW (BFF)';
if (!w.includes('"/api/mutual"')) {
  const i = w.indexOf(WA);
  if (i < 0 || w.indexOf(WA, i + 1) >= 0) { console.error('WORKER ANCHOR FAIL: no change made'); process.exit(1); }
  w = w.slice(0, i) + BLOCK + w.slice(i);
}

const S = '      // Mutual follows — people I follow AND they follow';
const E = '      setLoading(false)\n    })()';
const si = c.indexOf(S);
const ei = si < 0 ? -1 : c.indexOf(E, si);
if (si < 0 || ei < 0 || c.indexOf(S, si + 1) >= 0) { console.error('CLIENT ANCHOR FAIL: no change made'); process.exit(1); }
const NEW = `      const r = await fetch(API_BASE_URL + "/api/mutual?user=" + encodeURIComponent(userId)).then(x => x.json()).catch(() => null)
      if (cancelled) return
      if (!r || !r.success) {
        console.error("[MutualConnections]", r)
        setMutuals([]); setCommonCommunities([]); setCommonInterests([]); setLoading(false)
        return
      }
      setMutuals((r.mutuals || []).map((p) => ({ id: p.id, _profile: p, _photo: p.photo ? publicPhotoUrl(p.photo) : null })))
      setCommonCommunities(r.communities || [])
      setCommonInterests(r.interests || [])
`;
c = c.slice(0, si) + NEW + c.slice(ei);
if (!/import[^\n]*API_BASE_URL/.test(c)) c = 'import { API_BASE_URL } from "../lib/api"\n' + c;
if (!/supabase\./.test(c)) c = c.replace(/^import \{ supabase \} from [^\n]*\n/m, '');

const tmp = path.join('scripts', '.worker-check.mjs');
fs.writeFileSync(tmp, w);
try { cp.execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); }
catch (e) { fs.unlinkSync(tmp); console.error('SYNTAX FAIL: no change made\n' + String(e.stderr || e.message).slice(0, 400)); process.exit(1); }
fs.unlinkSync(tmp);
fs.writeFileSync(W, w); fs.writeFileSync(C, c);
console.log('OK: /api/mutual added, MutualConnections rewired. supabase refs left in component:', (c.match(/supabase\./g) || []).length);
