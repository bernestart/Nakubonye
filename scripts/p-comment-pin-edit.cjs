const fs = require('fs'), cp = require('child_process'), path = require('path');
const W = 'backend/_worker.js';
let w = fs.readFileSync(W, 'utf8');
if (w.includes('// ===== COMMENT PIN/EDIT (secured)')) { console.log('already applied'); process.exit(0); }
const BLOCK = `      // ===== COMMENT PIN/EDIT (secured): session identity, post-owner pin, author-only edit.
      if ((path === "/api/comments/pin" && request.method === "POST") || (path === "/api/comments" && request.method === "PATCH")) {
        const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { ...cors, "Content-Type": "application/json" } });
        const me = await getSessionUser(request, env, url);
        if (!me) return J({ success: false, error: "UNAUTHENTICATED" }, 401);
        const BIG = /^[1-9][0-9]{0,18}$/;
        try {
          const b = await request.json().catch(() => ({}));
          const source = String(b.source || "personal");
          if (source !== "personal" && source !== "community") return J({ success: false, error: "INVALID_SOURCE" }, 400);
          const tbl = source === "community" ? "community_post_comments" : "user_post_comments";
          const myId = String(me.id).toLowerCase();
          const cid = b.commentId == null ? "" : String(b.commentId);
          if (path === "/api/comments") {
            if (!BIG.test(cid)) return J({ success: false, error: "INVALID_COMMENT_ID" }, 400);
            const content = typeof b.content === "string" ? b.content.trim() : "";
            if (!content || content.length > 800) return J({ success: false, error: "INVALID_CONTENT" }, 400);
            const r = await queryDatabase("UPDATE " + tbl + " SET content = $3, edited_at = NOW() WHERE id = $1::bigint AND user_id = $2::uuid AND deleted_at IS NULL RETURNING id::text AS id, content, edited_at", [cid, myId, content]);
            if (!r.rows.length) return J({ success: false, error: "NOT_FOUND" }, 404);
            return J({ success: true, data: r.rows[0] });
          }
          const pid = String(b.postId || "");
          if (!BIG.test(pid)) return J({ success: false, error: "INVALID_POST_ID" }, 400);
          const ownSql = source === "community"
            ? "SELECT author_id::text AS author FROM community_posts WHERE id = $1::bigint LIMIT 1"
            : "SELECT user_id::text AS author FROM user_posts WHERE id = $1::bigint LIMIT 1";
          const pr = await queryDatabase(ownSql, [pid]);
          if (!pr.rows.length) return J({ success: false, error: "POST_NOT_FOUND" }, 404);
          if (String(pr.rows[0].author).toLowerCase() !== myId) return J({ success: false, error: "FORBIDDEN" }, 403);
          if (!cid) {
            if (b.unpinAll === true) { await queryDatabase("UPDATE " + tbl + " SET pinned_at = NULL WHERE post_id = $1::bigint", [pid]); return J({ success: true }); }
            return J({ success: false, error: "INVALID_COMMENT_ID" }, 400);
          }
          if (!BIG.test(cid)) return J({ success: false, error: "INVALID_COMMENT_ID" }, 400);
          const ok = await queryDatabase("SELECT 1 FROM " + tbl + " WHERE id = $1::bigint AND post_id = $2::bigint AND deleted_at IS NULL LIMIT 1", [cid, pid]);
          if (!ok.rows.length) return J({ success: false, error: "COMMENT_NOT_FOUND" }, 404);
          if (b.pinnedAt === null) {
            await queryDatabase("UPDATE " + tbl + " SET pinned_at = NULL WHERE id = $1::bigint AND post_id = $2::bigint", [cid, pid]);
            return J({ success: true, pinned: false });
          }
          await queryDatabase("UPDATE " + tbl + " SET pinned_at = NULL WHERE post_id = $1::bigint AND pinned_at IS NOT NULL AND id <> $2::bigint", [pid, cid]);
          await queryDatabase("UPDATE " + tbl + " SET pinned_at = NOW() WHERE id = $1::bigint AND post_id = $2::bigint", [cid, pid]);
          return J({ success: true, pinned: true });
        } catch (e) {
          console.error("comment pin/edit failed", e.message);
          return J({ success: false, error: "SERVER_ERROR" }, 500);
        }
      }

`;
const A = 'if (path === "/api/comments") {';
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
console.log('OK: secured pin + edit routes added');
