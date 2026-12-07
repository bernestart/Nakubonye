const fs = require('fs');
const F = 'src/components/PostCommentsSheet.jsx';
let s = fs.readFileSync(F, 'utf8');
if (!/supabase\./.test(s)) { console.log('already applied'); process.exit(0); }
const fail = (m) => { console.error('ANCHOR FAIL: ' + m + ' (no change made)'); process.exit(1); };
const count = (x) => s.split(x).length - 1;
const MARK = [
  'const { data } = await supabase.from(table).select(col).eq("id", postId).maybeSingle()',
  'setPostAuthorId(data?.[col] || null)',
  'const load = useCallback(async () => {',
  '}, [postId, table, reactTable])',
  'let query = supabase.from("profiles").select("id, display_name, username, is_verified").limit(8)',
  'const blocked = await loadBlockedIds(myId)',
  '// META-SCALE: Personal comments go to Cloudflare, Community stays on Supabase',
  'error = supabaseRes.error;',
  'async function saveEdit(id) {',
  'function grouped() {',
];
for (const m of MARK) if (count(m) !== 1) fail(m.slice(0, 70) + ' found ' + count(m) + 'x');
const rc = s.match(/const \{ data: allowed \} = await supabase\.rpc\("can_comment", \{[\s\S]*?\}\)/g);
if (!rc || rc.length !== 1) fail('can_comment rpc');
function range(a, b, rep, incl) {
  const i = s.indexOf(a), j = s.indexOf(b, i + a.length);
  if (i < 0 || j < 0) fail(a.slice(0, 50));
  s = s.slice(0, i) + rep + s.slice(incl ? j + b.length : j);
}
// 1. author lookup effect: now comes from the load response
s = s.replace(MARK[0], () => '');
s = s.replace(MARK[1], () => '');
// 2. load()
const LOAD = `const load = useCallback(async () => {
    setLoading(true)
    try {
      const src = source === "personal" ? "personal" : "community"
      const res = await fetch(API_BASE_URL + "/api/post-comments?postId=" + encodeURIComponent(postId) + "&source=" + src).then((r) => r.json()).catch(() => null)
      if (res && res.success) {
        const pm = new Map((res.profiles || []).map((p) => [p.id, p]))
        const list = (res.comments || []).map((c) => {
          const p = pm.get(c.user_id)
          return p ? { ...c, display_name: p.display_name, username: p.username, is_verified: p.is_verified } : c
        }).sort((a, b) => {
          if (a.pinned_at && !b.pinned_at) return -1
          if (b.pinned_at && !a.pinned_at) return 1
          return new Date(a.created_at) - new Date(b.created_at)
        })
        setComments(list)
        onCountChangeRef.current?.(list.filter((c) => !c.deleted_at).length)
        setPostAuthorId(res.postAuthorId || null)
        setCanComment(res.canComment !== false)
        setCanCommentReason(res.canComment === false ? "This user doesn't accept comments" : "")
        setProfiles(pm)
        setPhotos(new Map((res.photos || []).map((x) => [x.user_id, x.storage_path])))
        const rmap = new Map()
        ;(res.reactions || []).forEach((r) => {
          if (!rmap.has(r.comment_id)) rmap.set(r.comment_id, new Map())
          rmap.get(r.comment_id).set(r.user_id, r.reaction)
        })
        setReactions(rmap)
      } else {
        setComments([]); setProfiles(new Map()); setPhotos(new Map()); setReactions(new Map())
        setCanComment(false); setCanCommentReason("Comments are unavailable")
      }
    } catch (e) { console.error("load comments failed", e) }
    setLoading(false)
  }, [postId, source])`;
range(MARK[2], MARK[3], LOAD, true);
// 3. mention search: server route, keep client block filter
range(MARK[4], MARK[5], `const mr = await fetch(API_BASE_URL + "/api/profiles/mentions?q=" + encodeURIComponent(q)).then((r) => r.json()).catch(() => null)
        const data = mr && mr.success ? mr.data : []
        `, false);
// 4. can_comment: server enforces it on insert; use the flag from load
s = s.replace(rc[0], () => 'const allowed = canComment');
// 5. insert
const ci = s.indexOf(MARK[6]);
const ei = s.indexOf(MARK[7], ci);
const bi = s.indexOf('}', ei + MARK[7].length);
if (ci < 0 || ei < 0 || bi < 0) fail('insert block');
const INS = `// Insert via BFF: session identity, visibility and can_comment enforced server-side
      {
        const res = await fetch(API_BASE_URL + "/api/post-comments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "insert", source: source === "personal" ? "personal" : "community", postId: String(postId), content: body.slice(0, 800), replyToId: optimisticComment.reply_to_id }),
        }).then((r) => r.json()).catch((e) => ({ success: false, error: e.message }))
        if (res.success) data = res.data
        else error = new Error(res.error || "Comment failed")
      }`;
s = s.slice(0, ci) + INS + s.slice(bi + 1);
// 6. edit / pin / delete / reactions
const FN = `const jpost = (p, m, body) => fetch(API_BASE_URL + p, { method: m, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json()).catch(() => null)
  const srcName = () => (source === "personal" ? "personal" : "community")

  async function saveEdit(id) {
    const body = editText.trim()
    if (!body || busy) return
    setBusy(true)
    const res = await jpost("/api/comments", "PATCH", { source: srcName(), commentId: String(id), content: body.slice(0, 800) })
    setBusy(false)
    if (!res || !res.success) return
    const nowIso = (res.data && res.data.edited_at) || new Date().toISOString()
    setComments((cur) => cur.map((c) => c.id === id ? { ...c, content: body.slice(0, 800), edited_at: nowIso } : c))
    setEditingId(null); setEditText("")
  }

  async function togglePin(comment) {
    if (!postAuthorId || String(postAuthorId).toLowerCase() !== String(myId).toLowerCase()) return
    const next = comment.pinned_at ? null : new Date().toISOString()
    tap("light")
    const res = await jpost("/api/comments/pin", "POST", { source: srcName(), postId: String(postId), commentId: String(comment.id), pinnedAt: next })
    if (!res || !res.success) return
    setComments((cur) => {
      const updated = cur.map((c) => {
        if (c.id === comment.id) return { ...c, pinned_at: next }
        if (next && c.pinned_at) return { ...c, pinned_at: null }
        return c
      })
      return updated.slice().sort((a, b) => {
        if (a.pinned_at && !b.pinned_at) return -1
        if (b.pinned_at && !a.pinned_at) return 1
        return new Date(a.created_at) - new Date(b.created_at)
      })
    })
  }

  async function remove(id) {
    if (!confirm("Delete this comment?")) return
    const res = await jpost("/api/post-comments", "POST", { action: "delete", source: srcName(), postId: String(postId), commentId: String(id) })
    if (!res || !res.success) return
    setComments((cur) => cur.map((c) => c.id === id ? { ...c, deleted_at: new Date().toISOString(), content: "[deleted]", pinned_at: null } : c))
  }

  async function toggleReaction(id, emoji) {
    if (!myId) return
    tap("light")
    const cur = reactions.get(id)?.get(myId)
    const next = new Map(reactions)
    const inner = new Map(next.get(id) || [])
    if (cur === emoji) inner.delete(myId)
    else inner.set(myId, emoji)
    next.set(id, inner)
    setReactions(next)
    setPickerFor(null)
    const res = await jpost("/api/comment_reactions", "POST", { source: srcName(), commentId: String(id), action: cur === emoji ? "remove" : "set", reaction: emoji })
    if (!res || !res.success) setReactions(reactions)
  }

  `;
range(MARK[8], MARK[9], FN, false);
// imports
if (!/import[^\n]*API_BASE_URL/.test(s)) s = 'import { API_BASE_URL } from "../lib/api"\n' + s;
if (!/supabase\./.test(s)) s = s.replace(/^import \{ supabase \} from [^\n]*\r?\n/m, '');
// syntax gate
try { require('esbuild').transformSync(s, { loader: 'jsx' }); console.log('esbuild syntax check passed'); }
catch (e) { if (e && e.errors) { console.error('SYNTAX FAIL: no change made\n' + e.errors.slice(0, 2).map((x) => x.text + ' @' + x.location.line).join('\n')); process.exit(1); } console.log('esbuild not available, skipping syntax gate'); }
fs.writeFileSync(F, s);
console.log('OK: PostCommentsSheet rewired. supabase refs left:', (s.match(/supabase\./g) || []).length);
