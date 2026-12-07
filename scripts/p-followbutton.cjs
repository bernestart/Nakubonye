const fs = require('fs');
const F = 'src/components/FollowButton.jsx';
let s = fs.readFileSync(F, 'utf8');
if (!s.includes('supabase.from("follows")')) { console.log('already applied'); process.exit(0); }
const R = [
[`      const [out, inc] = await Promise.all([
        supabase.from("follows").select("follower_id").eq("follower_id", myId).eq("following_id", userId).maybeSingle(),
        supabase.from("follows").select("follower_id").eq("follower_id", userId).eq("following_id", myId).maybeSingle(),
      ])
      if (cancelled) return
      if (out.error) console.error("[FollowButton/load-out]", out.error)
      if (inc.error) console.error("[FollowButton/load-inc]", inc.error)
      if (out.data) setState("following")
      else if (inc.data) setState("follow_back")
      else setState("follow")`,
`      const r = await fetch(API_BASE_URL + "/api/follow/status?user=" + encodeURIComponent(userId)).then(x => x.json()).catch(() => null)
      if (cancelled) return
      if (!r || !r.success) { console.error("[FollowButton/load]", r); setState("follow"); return }
      if (r.following) setState("following")
      else if (r.followedBy) setState("follow_back")
      else setState("follow")`],
[`      const { error } = await supabase.from("follows").delete()
        .eq("follower_id", myId).eq("following_id", userId)
      if (error) {
        console.error("[FollowButton/delete]", error)
        setState(prev); onFollowChange?.(true)
      }`,
`      const r = await fetch(API_BASE_URL + "/api/follow?user=" + encodeURIComponent(userId), { method: "DELETE" }).then(x => x.json()).catch(() => null)
      if (!r || !r.success) {
        console.error("[FollowButton/delete]", r)
        setState(prev); onFollowChange?.(true)
      }`],
[`      const { error } = await supabase.from("follows")
        .insert({ follower_id: myId, following_id: userId })
      if (error && !error.message.includes("duplicate")) {
        console.error("[FollowButton/insert]", error)
        setState(prev); onFollowChange?.(false)
      } else if (!error) {
        try {
          await supabase.from("notifications").insert({
            user_id: userId, actor_id: myId, type: "follow",
            ref_id: myId, ref_type: "profile", body: "started following you",
          })
        } catch (e) { console.warn("follow notify failed", e) }
      }`,
`      const r = await fetch(API_BASE_URL + "/api/follow", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId }) }).then(x => x.json()).catch(() => null)
      if (!r || !r.success) {
        console.error("[FollowButton/follow]", r)
        setState(prev); onFollowChange?.(false)
      }`],
];
for (const [a] of R) if (s.split(a).length !== 2) { console.error('ANCHOR FAIL: no change made'); process.exit(1); }
for (const [a, b] of R) s = s.replace(a, () => b);
if (!s.includes('API_BASE_URL }') && !/import[^\n]*API_BASE_URL/.test(s)) s = 'import { API_BASE_URL } from "../lib/api"\n' + s;
fs.writeFileSync(F, s);
console.log('OK: FollowButton now uses /api/follow. supabase refs left:', (s.match(/supabase\./g) || []).length);
