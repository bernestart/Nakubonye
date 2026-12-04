# STATUS SNAPSHOT 2026-12-03 05:34 UTC (generated read-only, may be stale)

## git status
## main...origin/main
 M .gitignore
?? docs/STATUS-SNAPSHOT.md
?? scripts/snapshot.sh

## last 25 commits
301637a feat(db): 0002 member_count trigger on community_memberships
3dc85de fix(account): DeleteAccountModal calls POST /api/account/delete, drop Supabase RPC + signOut, Meta-rule warning text
0fc2192 feat(posts): batch-04b — PostDetail author+stats via bulk endpoints
4badda0 feat(posts): batch-04a — PostActionsSheet fully clean, +4 endpoints
2398289 fix(account-delete): use community_memberships.role='owner' (no schema assumptions)
16bfb7f docs(roadmap): T3.5 status after 03b8c + Brevo + account/delete (474 baseline)
e5a9b28 feat(account): POST /api/account/delete — Meta-style account purge
9210097 phase1: remove dead Supabase password-reset screens
4046292 security: admin checks fail closed, fix admin rpc placeholders, validate arg names
688eaad db: add migration 0001 (account deletion links, Meta message rule)
cb6dc95 feed: create queryClient in Feed (fixes crash after sign-up)
a61514e auth: one OTP per sign-up, auto sign-in after email verification
61fd6d7 auth: add deleteMany and updateMany to Neon adapter (fixes OTP verify crash)
c70063a auth: send sign-up/login codes through Brevo instead of Resend
5e0c008 fix(security): batch-03b8c authenticate community actions and reactions
4bf896f docs(roadmap): T3.5 status after 03b8b + boot fix, corrected baseline 499
5187b69 fix(boot): restore ReactDOM.createRoot split by crash-reporter patch
c4c163e fix(security): batch-03b8b members-only community messages, newest first
aea6b6e fix(security): batch-03b8a authenticate community state
7e745e1 feat(communities): batch-03b7 secure mentions and timer updates
00ccd40 feat(circles): batch-03b6 migrate audiences and favorites to BFF
cdce594 feat(groups): batch-03b5 — AddGroupMembers search/rpc/notify + JoinGroup myName, +3 endpoints (note: can_add_to_group now fail-open on transient errors)
8a3bb73 feat(groups): batch-03b4 — GroupMembers details/kick/role, +3 endpoints
de6c875 feat(groups): batch-03b3 — pinned+realtime/poll, group create, self-join, +3 endpoints (fix anchors)
2db1a17 feat(groups): batch-03b1+03b2 — timer/media/members + mentions/system/update, +6 endpoints

## tags
pre-profileview-client pre-roadmap-v2 pre-s1 pre-s2b pre-s3 pre-s3b pre-t2-interactions pre-t2-notifs profileview-done s3-done v1.6b-chat-permissions v1.6b-chat-purge v1.6b-chat-typing v1.6b-inbox-bff v1.6b-inbox-purge v1.6b-inbox-reads v2.0-T1-verified v2.0-T2-communitychat v2.0-T2-groupchat v2.0-core-verified 

## uncommitted changes summary
 .gitignore | 1 +
 1 file changed, 1 insertion(+)

## undefined-identifier guard
MISSING supabase in src/components/ReelViewer.jsx
MISSING API_BASE_URL in src/components/ReelViewer.jsx
MISSING supabase in src/screens/GroupChat.jsx
MISSING supabase in src/screens/PostDetail.jsx
MISSING supabase in src/screens/Reels.jsx
MISSING API_BASE_URL in src/screens/Reels.jsx
FOUND 6 undefined-identifier problem(s)

## supabase references left in src
281

## enforcement flags: Cloudflare secrets, ask the owner for current state
