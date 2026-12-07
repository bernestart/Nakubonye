const fs = require('fs'), cp = require('child_process'), path = require('path');
const W = 'backend/_worker.js', C = 'src/screens/Saved.jsx';
let w = fs.readFileSync(W, 'utf8'), c = fs.readFileSync(C, 'utf8');
if (w.includes('"/api/saved"') && !/supabase\./.test(c)) { console.log('already applied'); process.exit(0); }
const BLK = "NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.blocker_id = $1::uuid AND x.blocked_id = AUTH) OR (x.blocker_id = AUTH AND x.blocked_id = $1::uuid))";
const MATCH = "EXISTS (SELECT 1 FROM matches m WHERE (m.user_one_id = $1::uuid AND m.user_two_id = AUTH) OR (m.user_two_id = $1::uuid AND m.user_one_id = AUTH))";
const PHOTO = "(SELECT ph.storage_path FROM profile_photos ph WHERE ph.user_id = AUTH ORDER BY ph.is_primary DESC NULLS LAST, ph.display_order ASC NULLS LAST LIMIT 1) AS photo";
const BLOCK = `      // ===== SAVED (BFF): saved posts + reels with server-side visibility, blocks and audience checks. Session identity only.
      if (path === "/api/saved" && request.method === "GET") {
        const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { ...cors, "Content-Type": "application/json" } });
        const me = await getSessionUser(request, env, url);
        if (!me) return J({ success: false, error: "UNAUTHENTICATED" }, 401);
        try {
          const myId = String(me.id).toLowerCase();
          const BLK = (a) => ${JSON.stringify(BLK)}.split("AUTH").join(a);
          const MATCH = (a) => ${JSON.stringify(MATCH)}.split("AUTH").join(a);
          const PHOTO = (a) => ${JSON.stringify(PHOTO)}.split("AUTH").join(a);
          const [pp, cp2, rr] = await Promise.all([
            queryDatabase("SELECT p.id, p.user_id, p.content, p.image_path, p.image_paths, p.created_at, s.created_at AS saved_at, pr.display_name, pr.username, " + PHOTO("p.user_id") + " FROM post_saves s JOIN user_posts p ON p.id = s.post_id LEFT JOIN profiles pr ON pr.id = p.user_id WHERE s.user_id = $1::uuid AND s.post_type = 'personal' AND p.is_active = true AND p.deleted_at IS NULL AND (p.user_id = $1::uuid OR ((p.publish_at IS NULL OR p.publish_at <= NOW()) AND " + BLK("p.user_id") + " AND (COALESCE(p.audience, 'public') = 'public' OR (p.audience = 'matches' AND " + MATCH("p.user_id") + ")))) ORDER BY s.created_at DESC LIMIT 100", [myId]),
            queryDatabase("SELECT p.id, p.author_id, p.community_id, p.content, p.image_path, p.created_at, s.created_at AS saved_at, pr.display_name, pr.username, " + PHOTO("p.author_id") + " FROM post_saves s JOIN community_posts p ON p.id = s.post_id JOIN communities c ON c.id = p.community_id LEFT JOIN profiles pr ON pr.id = p.author_id WHERE s.user_id = $1::uuid AND s.post_type = 'community' AND (p.author_id = $1::uuid OR ((c.privacy = 'public' OR EXISTS (SELECT 1 FROM community_memberships cm WHERE cm.community_id = p.community_id AND cm.user_id = $1::uuid)) AND " + BLK("p.author_id") + ")) ORDER BY s.created_at DESC LIMIT 100", [myId]),
            queryDatabase("SELECT r.*, s.created_at AS saved_at FROM reel_saves s JOIN reels r ON r.id = s.reel_id LEFT JOIN user_settings us ON us.user_id = r.user_id WHERE s.user_id = $1::uuid AND r.is_active = true AND (r.user_id = $1::uuid OR (" + BLK("r.user_id") + " AND (COALESCE(r.audience, 'public') = 'public' OR (r.audience = 'matches' AND " + MATCH("r.user_id") + ")) AND (COALESCE(us.who_can_see_reels, 'everyone') = 'everyone' OR (us.who_can_see_reels = 'matches' AND " + MATCH("r.user_id") + ") OR (us.who_can_see_reels = 'following' AND EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = r.user_id AND f.following_id = $1::uuid))))) ORDER BY s.created_at DESC LIMIT 100", [myId]),
          ]);
          const shape = (row, src, aid) => ({ ...row, _source: src, author_id: row[aid], author: { id: row[aid], display_name: row.display_name, username: row.username } });
          const posts = [...pp.rows.map((r) => shape(r, "personal", "user_id")), ...cp2.rows.map((r) => shape(r, "community", "author_id"))].sort((a, b) => new Date(b.saved_at) - new Date(a.saved_at));
          return J({ success: true, posts, reels: rr.rows });
        } catch (e) {
          console.error("saved failed", e.message);
          return J({ success: false, error: "SERVER_ERROR" }, 500);
        }
      }

`;
if (!w.includes('"/api/saved"')) {
  const A = '// ===== POST COMMENTS (BFF)';
  const i = w.indexOf(A);
  if (i < 0 || w.indexOf(A, i + 1) >= 0) { console.error('WORKER ANCHOR FAIL: no change made'); process.exit(1); }
  const ls = w.lastIndexOf('\n', i) + 1;
  w = w.slice(0, ls) + BLOCK + w.slice(ls);
}
const S = 'const [postSaves, reelSaves, listingSaves] = await Promise.all([';
const E = 'setListings(listingRows)';
if (c.split(S).length !== 2 || c.split(E).length !== 2) { console.error('CLIENT ANCHOR FAIL: no change made'); process.exit(1); }
const si = c.indexOf(S), ei = c.indexOf(E, si);
if (ei < 0) { console.error('CLIENT ANCHOR ORDER FAIL: no change made'); process.exit(1); }
const NEW = `const r = await fetch(API_BASE_URL + "/api/saved").then((x) => x.json()).catch(() => null)
      if (cancelled) return
      const ok = !!(r && r.success)
      setPosts(ok ? (r.posts || []).map((p) => ({ ...p, _prof: p.author, _photo: p.photo ? publicPhotoUrl(p.photo) : null })) : [])
      setReels(ok ? (r.reels || []) : [])
      setListings([])`;
c = c.slice(0, si) + NEW + c.slice(ei + E.length);
if (!/import[^\n]*API_BASE_URL/.test(c)) c = 'import { API_BASE_URL } from "../lib/api"\n' + c;
if (!/supabase\./.test(c)) c = c.replace(/^import \{ supabase \} from [^\n]*\r?\n/m, '');
const tmp = path.join('scripts', '.worker-check.mjs');
fs.writeFileSync(tmp, w);
try { cp.execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); }
catch (e) { fs.unlinkSync(tmp); console.error('WORKER SYNTAX FAIL: no change made\n' + String(e.stderr || e.message).slice(0, 400)); process.exit(1); }
fs.unlinkSync(tmp);
try { require('esbuild').transformSync(c, { loader: 'jsx' }); console.log('esbuild syntax check passed'); }
catch (e) { if (e && e.errors) { console.error('CLIENT SYNTAX FAIL: no change made\n' + e.errors.slice(0, 2).map((x) => x.text + ' @' + x.location.line).join('\n')); process.exit(1); } }
fs.writeFileSync(W, w); fs.writeFileSync(C, c);
console.log('OK: /api/saved added, Saved.jsx rewired. supabase refs left:', (c.match(/supabase\./g) || []).length);
