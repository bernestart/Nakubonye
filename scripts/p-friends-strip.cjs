const fs = require('fs'), cp = require('child_process'), path = require('path');
const W = 'backend/_worker.js', C = 'src/components/ProfileFriendsStrip.jsx';
let w = fs.readFileSync(W, 'utf8'), c = fs.readFileSync(C, 'utf8');
if (w.includes('"/api/friends-strip"') && !c.includes('supabase.from')) { console.log('already applied'); process.exit(0); }

const BLOCK = `      // ===== FRIENDS STRIP (BFF): people <user> follows, gated by followers_list_visibility, blocks filtered, DOB never sent.
      if (path === "/api/friends-strip" && request.method === "GET") {
        const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { ...cors, "Content-Type": "application/json" } });
        const me = await getSessionUser(request, env, url);
        if (!me) return J({ success: false, error: "UNAUTHENTICATED" }, 401);
        const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        try {
          const target = String(url.searchParams.get("user") || "");
          if (!UUID.test(target)) return J({ success: false, error: "BAD_USER" }, 400);
          const myId = String(me.id);
          const isSelf = target === myId;
          if (!isSelf) {
            const bl = await queryDatabase("SELECT 1 FROM blocks WHERE (blocker_id = $1::uuid AND blocked_id = $2::uuid) OR (blocker_id = $2::uuid AND blocked_id = $1::uuid) LIMIT 1", [myId, target]);
            if (bl.rows.length) return J({ success: true, people: [] });
            const st = await queryDatabase("SELECT followers_list_visibility FROM user_settings WHERE user_id = $1::uuid", [target]);
            const level = (st.rows[0] && st.rows[0].followers_list_visibility) || "everyone";
            let ok = false;
            if (level === "everyone") ok = true;
            else if (level === "matches") {
              const a = myId < target ? myId : target, b = myId < target ? target : myId;
              const m = await queryDatabase("SELECT 1 FROM matches WHERE user_one_id = $1::uuid AND user_two_id = $2::uuid LIMIT 1", [a, b]);
              ok = m.rows.length > 0;
            } else if (level === "followers") {
              const f = await queryDatabase("SELECT 1 FROM follows WHERE follower_id = $1::uuid AND following_id = $2::uuid LIMIT 1", [myId, target]);
              ok = f.rows.length > 0;
            }
            if (!ok) return J({ success: true, people: [] });
          }
          const r = await queryDatabase("SELECT p.id, p.display_name, p.username, p.is_verified, p.date_of_birth, (SELECT ph.storage_path FROM profile_photos ph WHERE ph.user_id = p.id ORDER BY ph.is_primary DESC NULLS LAST, ph.display_order ASC NULLS LAST LIMIT 1) AS photo, (SELECT count(*)::int FROM follows f2 WHERE f2.following_id = p.id AND f2.follower_id IN (SELECT following_id FROM follows WHERE follower_id = $1::uuid)) AS mutual FROM follows f JOIN profiles p ON p.id = f.following_id WHERE f.follower_id = $2::uuid AND NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.blocker_id = $1::uuid AND x.blocked_id = p.id) OR (x.blocker_id = p.id AND x.blocked_id = $1::uuid)) LIMIT 8", [myId, target]);
          const now = new Date();
          const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
          const people = r.rows.map((p) => {
            let masked = null;
            try {
              const v = p.date_of_birth;
              if (v) {
                const s = typeof v === "string" ? v.slice(0, 10) : new Date(v).toISOString().slice(0, 10);
                const mo = Number(s.slice(5, 7)), da = Number(s.slice(8, 10));
                let bd = Date.UTC(now.getUTCFullYear(), mo - 1, da);
                if (bd < today) bd = Date.UTC(now.getUTCFullYear() + 1, mo - 1, da);
                const days = Math.round((bd - today) / 86400000);
                if (days >= 0 && days < 7) masked = "2000-" + s.slice(5, 7) + "-" + s.slice(8, 10);
              }
            } catch (e) { masked = null; }
            return { id: p.id, display_name: p.display_name, username: p.username, is_verified: p.is_verified, photo: p.photo, mutual: p.mutual, date_of_birth: masked };
          });
          return J({ success: true, people });
        } catch (e) {
          console.error("friends-strip failed", e.message);
          return J({ success: false, error: "SERVER_ERROR" }, 500);
        }
      }

`;
if (!w.includes('"/api/friends-strip"')) {
  const WA = '      // ===== MUTUAL (BFF)';
  const i = w.indexOf(WA);
  if (i < 0 || w.indexOf(WA, i + 1) >= 0) { console.error('WORKER ANCHOR FAIL: no change made'); process.exit(1); }
  w = w.slice(0, i) + BLOCK + w.slice(i);
}

const S = '      const { data: rows } = await supabase\n        .from("follows")\n        .select("following_id")\n        .eq("follower_id", userId)\n        .limit(30)';
const E = '      if (cancelled) return\n      setPeople(ids.slice(0, 8)';
const si = c.indexOf(S);
const ei = si < 0 ? -1 : c.indexOf(E, si);
if (si < 0 || ei < 0 || c.indexOf(S, si + 1) >= 0) { console.error('CLIENT ANCHOR FAIL: no change made'); process.exit(1); }
const NEW = `      const r = await fetch(API_BASE_URL + "/api/friends-strip?user=" + encodeURIComponent(userId)).then(x => x.json()).catch(() => null)
      if (cancelled) return
      const list = r && r.success ? (r.people || []) : []
      const ids = list.map((p) => p.id)
      if (ids.length === 0) { setPeople([]); setLoading(false); return }
      const pMap = new Map(list.map((p) => [p.id, p]))
      const photoMap = new Map(list.filter((p) => p.photo).map((p) => [p.id, p.photo]))
      const mutualMap = new Map(list.map((p) => [p.id, Number(p.mutual) || 0]))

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
console.log('OK: /api/friends-strip added, ProfileFriendsStrip rewired. supabase refs left:', (c.match(/supabase\./g) || []).length);
