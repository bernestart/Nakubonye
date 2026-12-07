const fs = require('fs'), cp = require('child_process'), path = require('path');
const W = 'backend/_worker.js';
let w = fs.readFileSync(W, 'utf8');
if (w.includes('"/api/post-comments"')) { console.log('already applied'); process.exit(0); }
const BLOCK = `      // ===== POST COMMENTS (BFF): read + insert + delete for personal/community posts. Session identity, post visibility, blocks, can_comment.
      if (path === "/api/post-comments" && (request.method === "GET" || request.method === "POST")) {
        const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { ...cors, "Content-Type": "application/json" } });
        const me = await getSessionUser(request, env, url);
        if (!me) return J({ success: false, error: "UNAUTHENTICATED" }, 401);
        const BIG = /^[1-9][0-9]{0,18}$/;
        const myId = String(me.id).toLowerCase();
        try {
          const isGet = request.method === "GET";
          const b = isGet ? {} : await request.json().catch(() => ({}));
          const source = String((isGet ? url.searchParams.get("source") : b.source) || "personal");
          if (source !== "personal" && source !== "community") return J({ success: false, error: "INVALID_SOURCE" }, 400);
          const pid = String((isGet ? url.searchParams.get("postId") : b.postId) || "");
          if (!BIG.test(pid)) return J({ success: false, error: "INVALID_POST_ID" }, 400);
          const ctbl = source === "community" ? "community_post_comments" : "user_post_comments";
          const rtbl = source === "community" ? "community_comment_reactions" : "user_comment_reactions";
          let authorId = null;
          if (source === "community") {
            const r = await queryDatabase("SELECT p.author_id::text AS author, c.privacy AS privacy, EXISTS(SELECT 1 FROM community_memberships m WHERE m.community_id = p.community_id AND m.user_id = $2::uuid) AS member FROM community_posts p JOIN communities c ON c.id = p.community_id WHERE p.id = $1::bigint LIMIT 1", [pid, myId]);
            if (!r.rows.length) return J({ success: false, error: "POST_NOT_FOUND" }, 404);
            authorId = String(r.rows[0].author).toLowerCase();
            if (authorId !== myId && r.rows[0].privacy !== "public" && !r.rows[0].member) return J({ success: false, error: "FORBIDDEN" }, 403);
          } else {
            const r = await queryDatabase("SELECT p.user_id::text AS author, COALESCE(p.audience, 'public') AS audience, EXISTS(SELECT 1 FROM matches m WHERE (m.user_one_id = $2::uuid AND m.user_two_id = p.user_id) OR (m.user_two_id = $2::uuid AND m.user_one_id = p.user_id)) AS matched FROM user_posts p WHERE p.id = $1::bigint AND p.is_active = true AND p.deleted_at IS NULL AND (p.user_id = $2::uuid OR p.publish_at IS NULL OR p.publish_at <= NOW()) LIMIT 1", [pid, myId]);
            if (!r.rows.length) return J({ success: false, error: "POST_NOT_FOUND" }, 404);
            authorId = String(r.rows[0].author).toLowerCase();
            if (authorId !== myId) {
              const aud = String(r.rows[0].audience);
              if (aud === "matches") { if (!r.rows[0].matched) return J({ success: false, error: "FORBIDDEN" }, 403); }
              else if (aud !== "public") return J({ success: false, error: "FORBIDDEN" }, 403);
            }
          }
          if (authorId !== myId) {
            const bl = await queryDatabase("SELECT 1 FROM blocks WHERE (blocker_id = $1::uuid AND blocked_id = $2::uuid) OR (blocker_id = $2::uuid AND blocked_id = $1::uuid) LIMIT 1", [myId, authorId]);
            if (bl.rows.length) return J({ success: false, error: "POST_NOT_FOUND" }, 404);
          }
          let canComment = true;
          if (authorId !== myId) {
            const cc = await queryDatabase("SELECT public.can_comment($1::uuid, $2::uuid) AS allowed", [myId, authorId]);
            canComment = cc.rows[0] ? cc.rows[0].allowed !== false : true;
          }
          if (isGet) {
            const cr = await queryDatabase("SELECT c.id::text AS id, c.user_id::text AS user_id, CASE WHEN c.deleted_at IS NULL THEN c.content ELSE '' END AS content, c.created_at, c.reply_to_id::text AS reply_to_id, c.edited_at, c.deleted_at, c.pinned_at FROM " + ctbl + " c WHERE c.post_id = $1::bigint AND NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.blocker_id = $2::uuid AND x.blocked_id = c.user_id) OR (x.blocker_id = c.user_id AND x.blocked_id = $2::uuid)) ORDER BY c.created_at ASC LIMIT 300", [pid, myId]);
            const comments = cr.rows;
            let profiles = [], photos = [], reactions = [];
            if (comments.length) {
              const uids = [...new Set(comments.map((c) => c.user_id))];
              const cids = comments.map((c) => c.id);
              const [pr, ph, rc] = await Promise.all([
                queryDatabase("SELECT id::text AS id, display_name, username, is_verified FROM profiles WHERE id = ANY($1::uuid[])", [uids]),
                queryDatabase("SELECT DISTINCT ON (user_id) user_id::text AS user_id, storage_path FROM profile_photos WHERE user_id = ANY($1::uuid[]) ORDER BY user_id, is_primary DESC NULLS LAST, display_order ASC NULLS LAST", [uids]),
                queryDatabase("SELECT comment_id::text AS comment_id, user_id::text AS user_id, reaction FROM " + rtbl + " WHERE comment_id = ANY($1::bigint[])", [cids]),
              ]);
              profiles = pr.rows; photos = ph.rows; reactions = rc.rows;
            }
            return J({ success: true, postAuthorId: authorId, canComment, comments, profiles, photos, reactions });
          }
          const action = String(b.action || "");
          if (action === "insert") {
            if (!canComment) return J({ success: false, error: "COMMENTS_DISABLED" }, 403);
            const content = typeof b.content === "string" ? b.content.trim() : "";
            if (!content || content.length > 800) return J({ success: false, error: "INVALID_CONTENT" }, 400);
            const rr = b.replyToId == null || b.replyToId === "" ? "" : String(b.replyToId);
            if (rr) {
              if (!BIG.test(rr)) return J({ success: false, error: "INVALID_REPLY_ID" }, 400);
              const pc = await queryDatabase("SELECT 1 FROM " + ctbl + " WHERE id = $1::bigint AND post_id = $2::bigint AND deleted_at IS NULL LIMIT 1", [rr, pid]);
              if (!pc.rows.length) return J({ success: false, error: "REPLY_NOT_FOUND" }, 404);
            }
            const ins = await queryDatabase("INSERT INTO " + ctbl + " (post_id, user_id, content, reply_to_id) VALUES ($1::bigint, $2::uuid, $3, $4::bigint) RETURNING id::text AS id, post_id::text AS post_id, user_id::text AS user_id, content, created_at, reply_to_id::text AS reply_to_id, edited_at, pinned_at", [pid, myId, content, rr || null]);
            return J({ success: true, data: ins.rows[0] });
          }
          if (action === "delete") {
            const cid = String(b.commentId || "");
            if (!BIG.test(cid)) return J({ success: false, error: "INVALID_COMMENT_ID" }, 400);
            const d = await queryDatabase("UPDATE " + ctbl + " SET deleted_at = NOW(), content = '[deleted]', pinned_at = NULL WHERE id = $1::bigint AND post_id = $2::bigint AND deleted_at IS NULL AND (user_id = $3::uuid OR $4::boolean) RETURNING id::text AS id", [cid, pid, myId, authorId === myId]);
            if (!d.rows.length) return J({ success: false, error: "NOT_FOUND" }, 404);
            return J({ success: true });
          }
          return J({ success: false, error: "INVALID_ACTION" }, 400);
        } catch (e) {
          console.error("post-comments failed", e.message);
          return J({ success: false, error: "SERVER_ERROR" }, 500);
        }
      }

`;
const A = '// ===== COMMENT PIN/EDIT (secured)';
const i = w.indexOf(A);
if (i < 0 || w.indexOf(A, i + 1) >= 0) { console.error('ANCHOR FAIL: no change made'); process.exit(1); }
const ls = w.lastIndexOf('\n', i) + 1;
w = w.slice(0, ls) + BLOCK + w.slice(ls);
const tmp = path.join('scripts', '.worker-check.mjs');
fs.writeFileSync(tmp, w);
try { cp.execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); }
catch (e) { fs.unlinkSync(tmp); console.error('SYNTAX FAIL: no change made\n' + String(e.stderr || e.message).slice(0, 400)); process.exit(1); }
fs.unlinkSync(tmp);
fs.writeFileSync(W, w);
console.log('OK: /api/post-comments added');
