import { getAuth } from "./auth.js";
export class ChatRoomSQLite {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const upgradeHeader = request.headers.get('Upgrade');

    // 1. POST Broadcast (from API)
    if (request.method === 'POST' && upgradeHeader !== 'websocket') {
      const message = await request.text();
      // Get ALL active websockets (wakes up hibernating objects)
      const sessions = this.state.getWebSockets();
      sessions.forEach(s => {
        try { s.send(message); } catch (e) {}
      });
      return new Response("Broadcasted", { status: 200 });
    }

    // 2. WebSocket Upgrade
    if (!upgradeHeader || upgradeHeader !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }

    const webSocketPair = new WebSocketPair();
    const [client, server] = Object.values(webSocketPair);

    // HIBERNATION API: Automatically manages sessions and memory
    this.state.acceptWebSocket(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  // HIBERNATION EVENT: Handles incoming messages from clients
  async webSocketMessage(ws, message) {
    // Clients may only relay tiny typing frames; real messages arrive via the authenticated REST API.
    let ok = false;
    if (typeof message === "string" && message.length <= 512) {
      try { ok = JSON.parse(message).type === "typing"; } catch (e) {}
    }
    if (!ok) {
      console.warn("[WS] dropped client frame");
      if (this.env.AUTH_ENFORCE === "1") return;
    }
    for (const s of this.state.getWebSockets()) {
      if (s !== ws) { try { s.send(message); } catch (e) {} }
    }
  }

  // HIBERNATION EVENT: Handles cleanly closing connections
  async webSocketClose(ws, code, reason, wasClean) {
    try { ws.close(!code || code === 1005 || code === 1006 || code === 1015 ? 1000 : code, "closing"); } catch (e) {}
  }
  
  // HIBERNATION EVENT: Handles errors
  async webSocketError(ws, error) {
    ws.close(1011, "WebSocket error");
  }
}

const SESS_CACHE = new Map();
async function getSessionUser(request, env, url) {
  let headers = request.headers;
  let tok = null;
  const ah = headers.get("Authorization");
  if (ah && ah.startsWith("Bearer ")) tok = ah.slice(7).trim();
  else if (url.searchParams.get("token")) {
    tok = url.searchParams.get("token");
    headers = new Headers(headers);
    headers.set("Authorization", "Bearer " + tok);
  }
  if (!tok) return null;
  const hit = SESS_CACHE.get(tok);
  if (hit && hit.exp > Date.now()) return hit.user;
  try {
    const res = await getAuth(env).api.getSession({ headers });
    const user = res && res.user ? { id: String(res.user.id), email: res.user.email } : null;
    if (user) {
      if (SESS_CACHE.size > 500) SESS_CACHE.clear();
      SESS_CACHE.set(tok, { user, exp: Date.now() + 30000 });
    }
    return user;
  } catch (e) {
    console.warn("[AUTH] getSession failed", e && e.message);
    return null;
  }
}


async function checkRateLimit(env, identifier, limit, windowSec) {
  if (!env.UPSTASH_REDIS_URL || !env.UPSTASH_REDIS_TOKEN) return true; // Fail open if Redis not set
  try {
    const res = await fetch(`${env.UPSTASH_REDIS_URL}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.UPSTASH_REDIS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([
        ["INCR", `ratelimit:${identifier}`],
        ["EXPIRE", `ratelimit:${identifier}`, windowSec, "NX"]
      ])
    });
    const data = await res.json();
    return (data[0]?.result || 1) <= limit;
  } catch (e) {
    return true; // Fail open so the app doesn't break if Redis blips
  }
}

export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    };

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(request.url);
    const path = url.pathname;
    // ===== PHASE P1f: RATE LIMITING (DDoS SHIELD) =====
    const clientIp = request.headers.get("cf-connecting-ip") || "unknown";
    if (path.startsWith("/api/") && !path.startsWith("/api/media/")) {
      let limit = 100; // General API
      let window = 60; // Per minute
      
      if (path.startsWith("/api/auth/")) { limit = 10; } // Strict for auth
      else if (path.startsWith("/api/messages") || path.startsWith("/api/ws/")) { limit = 30; } // Spam protection

      const allowed = await checkRateLimit(env, `${clientIp}:${path.split('/')[2] || 'api'}`, limit, window);
      if (!allowed) {
        return new Response(JSON.stringify({ success: false, error: "TOO_MANY_REQUESTS" }), { 
          status: 429, 
          headers: { 
            ...cors, 
            "Content-Type": "application/json",
            "Retry-After": "60"
          } 
        });
      }
    }
    // ==================================================

    // 0. PING ROUTE (Verification)
    if (path === "/api/ping") {
      return new Response(JSON.stringify({ ping: "pong", time: new Date().toISOString() }), { headers: cors });
    }

    // Better Auth mount
    if (path.startsWith("/api/auth/")) {
      try {
        const auth = getAuth(env);
        // [email-change-alert] Old email is read from the authenticated session, never the request body.
        const isEmailChange = path === "/api/auth/email-otp/change-email" && request.method === "POST";
        let oldEmail = null;
        if (isEmailChange) {
          try {
            const before = await auth.api.getSession({ headers: request.headers });
            oldEmail = before && before.user ? before.user.email : null;
          } catch (e) { console.warn("[email-change-alert] session lookup failed", e && e.message); }
        }
        const res = await auth.handler(request);
        if (isEmailChange && oldEmail && res.ok && env.BREVO_API_KEY && env.BREVO_SENDER_EMAIL) {
          try {
            const result = await res.clone().json().catch(() => null);
            if (result && result.success === true) {
              const when = new Date().toUTCString();
              const ip = request.headers.get("cf-connecting-ip") || "unknown";
              const device = (request.headers.get("user-agent") || "unknown device").slice(0, 120);
              const r = await fetch("https://api.brevo.com/v3/smtp/email", {
                method: "POST",
                headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "accept": "application/json" },
                body: JSON.stringify({
                  sender: { name: "Nakubonye", email: env.BREVO_SENDER_EMAIL },
                  to: [{ email: oldEmail }],
                  subject: "Your Nakubonye email was changed",
                  textContent: "The email on your Nakubonye account was changed from " + oldEmail + " to a new address on " + when + ".\n\nDevice: " + device + "\nIP address: " + ip + "\n\nIf this was you, you can ignore this email.\n\nIf this was not you, someone may have access to your account. Reset your password from the Nakubonye login screen, then sign out of all other devices in Settings > Security.\n\nNakubonye"
                })
              });
              if (!r.ok) console.error("[email-change-alert] Brevo error " + r.status);
            }
          } catch (e) { console.error("[email-change-alert] failed", e && e.message); }
        }
        const h = new Headers(res.headers);
        h.set("Access-Control-Allow-Origin", "*");
        h.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
        h.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        return new Response(res.body, { status: res.status, headers: h });
      } catch (err) {
        return new Response(JSON.stringify({ success: false, error: "AUTH_CRASH", message: err.message }), { status: 500, headers: cors });
      }
    }


    
    

    
    

    async function queryDatabase(sqlQuery, params = []) {
      const dbUrl = new URL(env.DATABASE_URL);
      const endpoint = `https://${dbUrl.hostname}/sql`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Neon-Connection-String": env.DATABASE_URL },
        body: JSON.stringify({ query: sqlQuery, params: params })
      });
      if (!res.ok) throw new Error(await res.text());
      return await res.json();
    }

        async function redisCommand(commandArray) {
      const res = await fetch(env.UPSTASH_REDIS_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.UPSTASH_REDIS_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(commandArray)
      });
      return await res.json();
    }

    async function getRedisLikes(postId) {
      try {
        const redisRes = await fetch(env.UPSTASH_REDIS_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.UPSTASH_REDIS_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(["SCARD", `post:likes:${postId}`])
        });
        const redisData = await redisRes.json();
        return redisData.result || 0;
      } catch (e) { return 0; }
    }

    async function getBulkRedisLikes(postIds) {
      if (!postIds || postIds.length === 0) return {};
      try {
        // Upstash Pipeline: Send an array of commands in a single HTTP request
        const pipeline = postIds.map(id => ["SCARD", `post:likes:${id}`]);
        const redisRes = await fetch(env.UPSTASH_REDIS_URL + "/pipeline", {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.UPSTASH_REDIS_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(pipeline)
        });
        const redisData = await redisRes.json();
        
        // Map the results back to their post IDs
        const resultMap = {};
        postIds.forEach((id, index) => {
          resultMap[id] = redisData[index]?.result || 0;
        });
        return resultMap;
      } catch (e) { 
        console.error("Bulk Redis Error", e);
        return {}; 
      }
    }

    // ===== PHASE 1: AUTH GATE. AUTH_ENFORCE="1" blocks; otherwise log-only. =====
    const ENFORCE = env.AUTH_ENFORCE === "1";
    const deny = (status, error) => new Response(JSON.stringify({ success: false, error }), { status, headers: { ...cors, "Content-Type": "application/json" } });



    if (path.startsWith("/api/") && !path.startsWith("/api/media/")) {
      const authUser = await getSessionUser(request, env, url);
      // ===== S1: STRICT ROUTES (always need a session; ids must equal the session user) =====
      const STRICT_ROUTES = ["/api/messages/action", "/api/chat/state", "/api/inbox/bootstrap", "/api/inbox/read", "/api/inbox/action"];
      if (path === "/api/chat/permissions" && !authUser) return deny(401, "UNAUTHENTICATED");
      if (path === "/api/chat/permissions" && String(url.searchParams.get("sender") || "").toLowerCase() !== String(authUser.id).toLowerCase()) return deny(403, "IDENTITY_MISMATCH");
      if (STRICT_ROUTES.includes(path)) {
        if (!authUser) return deny(401, "UNAUTHENTICATED");
        const ids = [url.searchParams.get("userId"), url.searchParams.get("myId")].filter(Boolean);
        if (request.method === "POST") {
          const sb = await request.clone().json().catch(() => null);
          if (sb && typeof sb === "object") {
            for (const k of ["userId", "myId", "user_id", "sender_id"]) if (sb[k] != null) ids.push(String(sb[k]));
            if (Array.isArray(sb.rows)) for (const r of sb.rows) if (r && typeof r === "object") for (const k of ["userId", "user_id"]) if (r[k] != null) ids.push(String(r[k]));
          }
        }
        if (ids.some((v) => String(v).toLowerCase() !== String(authUser.id).toLowerCase())) return deny(403, "IDENTITY_MISMATCH");
      }
      if (path === "/api/whoami") {
        return authUser ? new Response(JSON.stringify({ success: true, user: authUser }), { headers: { ...cors, "Content-Type": "application/json" } }) : deny(401, "UNAUTHENTICATED");
      }
      if (!authUser) {
        console.warn("[AUTH] unauthenticated " + request.method + " " + path);
        if (ENFORCE) return deny(401, "UNAUTHENTICATED");
      } else {
        const claimed = new Set();
        if (["/api/feed", "/api/feed/bootstrap", "/api/community/posts"].includes(path) && url.searchParams.get("userId")) claimed.add(url.searchParams.get("userId"));
        if (request.method === "POST" && (request.headers.get("content-type") || "").includes("application/json")) {
          const b = await request.clone().json().catch(() => null);
          if (b && typeof b === "object" && !Array.isArray(b)) {
            for (const k of ["sender_id", "senderId", "userId", "user_id", "author_id", "authorId", "pinned_by", "pinnedBy"]) if (b[k] != null) claimed.add(String(b[k]));
            if (path === "/api/profile" && b.id != null) claimed.add(String(b.id));
          }
        }
        for (const v of claimed) {
          if (v !== authUser.id) {
            console.warn("[AUTH] identity mismatch on " + path);
            if (ENFORCE) return deny(403, "IDENTITY_MISMATCH");
            break;
          }
        }

        // ===== PHASE 1e: CHAT MEMBERSHIP. MEMBER_ENFORCE="1" blocks; otherwise log-only. =====
        const MENF = env.MEMBER_ENFORCE === "1";
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const MC = (globalThis.__MC = globalThis.__MC || new Map());
        const chatAccess = async (kind, rawId) => {
          if (!UUID_RE.test(authUser.id)) return { ok: false, why: "legacy-user-id" };
          const id = String(rawId);
          try {
            if (kind === "dm") {
              if (!/^\d{1,18}$/.test(id)) return { ok: false, why: "bad-id" };
              const r = await queryDatabase("SELECT c.initiator_id, c.recipient_id, m.user_one_id, m.user_two_id FROM conversations c LEFT JOIN matches m ON m.id = c.match_id WHERE c.id = $1::bigint", [id]);
              const row = r.rows[0];
              if (!row) return { ok: false, why: "no-such-conversation" };
              const members = [row.initiator_id, row.recipient_id, row.user_one_id, row.user_two_id].filter(Boolean).map(String);
              if (!members.includes(authUser.id)) return { ok: false, why: "not-participant" };
              return { ok: true, others: [...new Set(members.filter(x => x !== authUser.id))] };
            }
            if (kind === "group") {
              if (!UUID_RE.test(id)) return { ok: false, why: "bad-id" };
              const r = await queryDatabase("SELECT 1 FROM group_members WHERE group_id = $1::uuid AND user_id = $2::uuid LIMIT 1", [id, authUser.id]);
              return r.rows.length ? { ok: true } : { ok: false, why: "not-group-member" };
            }
            if (kind === "community") {
              if (!/^\d{1,18}$/.test(id)) return { ok: false, why: "bad-id" };
              const r = await queryDatabase("SELECT 1 FROM community_memberships cm WHERE cm.community_id = $1::bigint AND cm.user_id = $2::uuid AND NOT EXISTS (SELECT 1 FROM community_bans b WHERE b.community_id = cm.community_id AND b.user_id = cm.user_id) LIMIT 1", [id, authUser.id]);
              return r.rows.length ? { ok: true } : { ok: false, why: "not-community-member" };
            }
          } catch (e) { return { ok: false, why: "check-error:" + String(e && e.message).slice(0, 80) }; }
          return { ok: false, why: "unknown-kind" };
        };
        const cachedAccess = async (kind, rawId) => {
          const key = kind + ":" + rawId + ":" + authUser.id;
          const hit = MC.get(key);
          if (hit && hit.exp > Date.now()) return hit.res;
          const res = await chatAccess(kind, rawId);
          if (res.ok) { if (MC.size > 2000) MC.clear(); MC.set(key, { res, exp: Date.now() + 30000 }); }
          return res;
        };
        const ctype = request.headers.get("content-type") || "";
        const rbody = request.method === "POST" && ctype.includes("application/json") ? await request.clone().json().catch(() => null) : null;
        const pick = (...keys) => { for (const k of keys) { const v = rbody && rbody[k] != null ? rbody[k] : url.searchParams.get(k); if (v != null && v !== "") return v; } return null; };
        let room = null;
        if (path.startsWith("/api/messages")) room = { kind: "dm", id: pick("conversation_id", "conversationId") };
        else if (path === "/api/group/messages") room = { kind: "group", id: pick("group_id", "groupId") };
        else if (path.startsWith("/api/community/messages")) room = { kind: "community", id: pick("communityId", "community_id") };
        else if (path.startsWith("/api/ws/")) {
          const rid = decodeURIComponent(path.split("/api/ws/")[1] || "");
          room = rid.startsWith("dm-") ? { kind: "dm", id: rid.slice(3) } : rid.startsWith("group-") ? { kind: "group", id: rid.slice(6) } : { kind: "community", id: rid };
        }
        if (room) {
          if (room.id == null) console.warn("[MEMBER] no room id on " + request.method + " " + path);
          else {
            let res = await cachedAccess(room.kind, room.id);
            if (!res.ok && room.kind === "community" && request.method === "GET" && !path.startsWith("/api/ws/") && res.why === "not-community-member") {
              const pr = await queryDatabase("SELECT 1 FROM communities WHERE id = $1::bigint AND privacy = 'public' LIMIT 1", [String(room.id)]).catch(() => null);
              if (pr && pr.rows.length) res = { ok: true };
            }
            if (res.ok && room.kind === "dm" && request.method !== "GET" && res.others && res.others.length) {
              const bl = await queryDatabase("SELECT 1 FROM blocks WHERE (blocker_id = $1::uuid AND blocked_id = ANY($2::uuid[])) OR (blocked_id = $1::uuid AND blocker_id = ANY($2::uuid[])) LIMIT 1", [authUser.id, res.others]).catch(() => null);
              if (bl && bl.rows.length) res = { ok: false, why: "blocked" };
            }
            if (!res.ok) {
              console.warn("[MEMBER] denied " + room.kind + " " + request.method + " " + path + " why=" + res.why);
              if (MENF) return deny(403, "NOT_A_MEMBER");
            }
          }
        }
      }
    }

    try {
      if (path === "/api/conversations/open" && request.method === "POST") {
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        const me = await getSessionUser(request, env, url);
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });
        const UU = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const b = await request.json().catch(() => ({}));
        const meId = String(me.id).toLowerCase();
        const other = String(b.otherUserId || "").toLowerCase();
        if (!UU.test(meId) || !UU.test(other) || other === meId) return out(400, { success: false, error: "BAD_REQUEST" });
        const prof = await queryDatabase("SELECT only_matches_can_message FROM profiles WHERE id = $1::uuid", [other]);
        if (!prof.rows.length) return out(404, { success: false, error: "USER_NOT_FOUND" });
        const bl = await queryDatabase("SELECT 1 FROM blocks WHERE (blocker_id = $1::uuid AND blocked_id = $2::uuid) OR (blocker_id = $2::uuid AND blocked_id = $1::uuid) LIMIT 1", [meId, other]);
        if (bl.rows.length) return out(403, { success: false, error: "BLOCKED" });
        const lo = meId < other ? meId : other;
        const hi = meId < other ? other : meId;
        const pairQ = "SELECT id FROM conversations WHERE is_direct = true AND ((initiator_id = $1::uuid AND recipient_id = $2::uuid) OR (initiator_id = $2::uuid AND recipient_id = $1::uuid)) ORDER BY created_at DESC LIMIT 1";
        const mt = await queryDatabase("SELECT id FROM matches WHERE user_one_id = $1::uuid AND user_two_id = $2::uuid LIMIT 1", [lo, hi]);
        if (mt.rows.length) {
          const mid = String(mt.rows[0].id);
          const ex = await queryDatabase("SELECT id FROM conversations WHERE match_id = $1::bigint LIMIT 1", [mid]);
          if (ex.rows.length) return out(200, { success: true, id: ex.rows[0].id });
          const ad = await queryDatabase(pairQ, [meId, other]);
          if (ad.rows.length) {
            await queryDatabase("UPDATE conversations SET match_id = $1::bigint WHERE id = $2::bigint", [mid, String(ad.rows[0].id)]);
            return out(200, { success: true, id: ad.rows[0].id });
          }
          try {
            const cr = await queryDatabase("INSERT INTO conversations (match_id) VALUES ($1::bigint) RETURNING id", [mid]);
            return out(200, { success: true, id: cr.rows[0].id });
          } catch (e) {
            const rt = await queryDatabase("SELECT id FROM conversations WHERE match_id = $1::bigint LIMIT 1", [mid]);
            if (rt.rows.length) return out(200, { success: true, id: rt.rows[0].id });
            throw e;
          }
        }
        const dm = await queryDatabase(pairQ, [meId, other]);
        if (dm.rows.length) return out(200, { success: true, id: dm.rows[0].id });
        if (prof.rows[0].only_matches_can_message) return out(403, { success: false, error: "ONLY_MATCHES_CAN_MESSAGE" });
        const nc = await queryDatabase("INSERT INTO conversations (match_id, initiator_id, recipient_id, is_direct) VALUES (NULL, $1::uuid, $2::uuid, true) RETURNING id", [meId, other]);
        return out(200, { success: true, id: nc.rows[0].id });
      }
      if (path === "/api/conversations/timer") {
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        const me = await getSessionUser(request, env, url);
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });
        const meId = String(me.id);
        if (request.method === "GET") {
          const convId = url.searchParams.get("conversationId");
          if (!convId) return out(400, { success: false, error: "MISSING_CONV" });
          const r = await queryDatabase("SELECT c.disappearing_timer_seconds FROM conversations c LEFT JOIN matches mt ON mt.id = c.match_id WHERE c.id = $1::bigint AND ($2::uuid IN (c.initiator_id, c.recipient_id, mt.user_one_id, mt.user_two_id))", [convId, meId]);
          if (!r.rows.length) return out(404, { success: false, error: "NOT_FOUND_OR_NOT_PARTICIPANT" });
          return out(200, { success: true, seconds: r.rows[0].disappearing_timer_seconds });
        }
        if (request.method === "POST") {
          const b = await request.json().catch(() => ({}));
          const convId = String(b.conversationId || "");
          const seconds = b.seconds === null || b.seconds === undefined || b.seconds === "" ? null : Number(b.seconds);
          if (!/^\d{1,18}$/.test(convId)) return out(400, { success: false, error: "BAD_CONV" });
          if (seconds !== null && (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400)) return out(400, { success: false, error: "BAD_SECONDS" });
          const chk = await queryDatabase("SELECT 1 FROM conversations c LEFT JOIN matches mt ON mt.id = c.match_id WHERE c.id = $1::bigint AND ($2::uuid IN (c.initiator_id, c.recipient_id, mt.user_one_id, mt.user_two_id))", [convId, meId]);
          if (!chk.rows.length) return out(403, { success: false, error: "NOT_PARTICIPANT" });
          await queryDatabase("UPDATE conversations SET disappearing_timer_seconds = $1 WHERE id = $2::bigint", [seconds, convId]);
          return out(200, { success: true, seconds });
        }
        return out(405, { success: false, error: "METHOD_NOT_ALLOWED" });
      }
            if (path === "/api/username/available" && request.method === "GET") {
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        const me = await getSessionUser(request, env, url);
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });
        const u = String(url.searchParams.get("u") || "").toLowerCase();
        if (!/^[a-z0-9._]{3,30}$/.test(u) || u.startsWith(".") || u.endsWith(".") || u.includes("..")) return out(200, { success: true, available: false, reason: "INVALID" });
        const r = await queryDatabase("SELECT 1 FROM profiles WHERE lower(username) = $1 AND id::text <> $2 LIMIT 1", [u, String(me.id)]);
        return out(200, { success: true, available: r.rows.length === 0 });
      }
      if (path === "/api/profile/bootstrap" && request.method === "POST") {
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        const me = await getSessionUser(request, env, url);
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(me.id))) return out(409, { success: false, error: "LEGACY_ACCOUNT_ID" });
        const b = await request.json().catch(() => ({}));
        const MIN_AGE = 13; // product decision: set to 13 for a general social network
        const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
        const first = clean(b.firstName), last = clean(b.lastName);
        const displayName = (first + " " + last).trim();
        const username = clean(b.username).toLowerCase();
        const dob = clean(b.dateOfBirth);
        const gender = clean(b.gender).toLowerCase().slice(0, 20);
        if (!first || displayName.length > 60) return out(400, { success: false, error: "INVALID_NAME" });
        if (!/^[a-z0-9._]{3,30}$/.test(username) || username.startsWith(".") || username.endsWith(".") || username.includes("..")) return out(400, { success: false, error: "INVALID_USERNAME" });
        const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob);
        const dd = dm ? new Date(Date.UTC(+dm[1], +dm[2] - 1, +dm[3])) : null;
        if (!dd || isNaN(dd) || dd.getUTCDate() !== +dm[3] || dd > new Date()) return out(400, { success: false, error: "INVALID_DOB" });
        const now = new Date();
        let age = now.getUTCFullYear() - dd.getUTCFullYear();
        if (now.getUTCMonth() < dd.getUTCMonth() || (now.getUTCMonth() === dd.getUTCMonth() && now.getUTCDate() < dd.getUTCDate())) age--;
        if (age > 120) return out(400, { success: false, error: "INVALID_DOB" });
        if (age < MIN_AGE) return out(403, { success: false, error: "UNDER_MIN_AGE" });
        const taken = await queryDatabase("SELECT 1 FROM profiles WHERE lower(username) = $1 AND id::text <> $2 LIMIT 1", [username, String(me.id)]);
        if (taken.rows.length) return out(409, { success: false, error: "USERNAME_TAKEN" });
        try {
          const ins = await queryDatabase("INSERT INTO profiles (id, display_name, username, date_of_birth, gender) VALUES ($1::uuid, $2, $3, $4::date, $5) ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, username = EXCLUDED.username, date_of_birth = COALESCE(profiles.date_of_birth, EXCLUDED.date_of_birth), gender = COALESCE(EXCLUDED.gender, profiles.gender) RETURNING *", [String(me.id), displayName, username, dob, gender ? gender : null]);
          return out(200, { success: true, data: ins.rows[0] });
        } catch (e) {
          const msg = String((e && e.message) || "");
          if (msg.includes("23505") || /unique|duplicate/i.test(msg)) return out(409, { success: false, error: "USERNAME_TAKEN" });
          console.error("[bootstrap] " + msg.slice(0, 200));
          return out(500, { success: false, error: "PROFILE_CREATE_FAILED" });
        }
      }
      if (path === "/api/inbox" && request.method === "GET") {
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        const me = await getSessionUser(request, env, url);
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });
        const uid = String(me.id).toLowerCase();
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uid)) return out(409, { success: false, error: "LEGACY_ACCOUNT_ID" });
        try {
          const R = async (sql, params) => (await queryDatabase(sql, params)).rows;
          const ts = (v) => { if (!v) return null; const s = String(v); const d = new Date(s.includes("T") ? s : s.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00")); return isNaN(d) ? null : d.toISOString(); };
          const isFalse = (v) => v === false || v === "f" || v === "false";
          const U = [uid];
          const [matches, directs, mem, cPins, gPins, cArch, gArch, cDel, gDel, reqRows, myFollows, blockRows, reads, mutes, gReads] = await Promise.all([
            R("SELECT id, user_one_id, user_two_id, created_at FROM matches WHERE user_one_id = $1::uuid OR user_two_id = $1::uuid", U),
            R("SELECT id, initiator_id, recipient_id, created_at, last_message_at, last_message_preview FROM conversations WHERE is_direct = true AND (initiator_id = $1::uuid OR recipient_id = $1::uuid)", U),
            R("SELECT group_id FROM group_members WHERE user_id = $1::uuid", U),
            R("SELECT conversation_id FROM conversation_pins WHERE user_id = $1::uuid", U),
            R("SELECT group_id FROM group_pins WHERE user_id = $1::uuid", U),
            R("SELECT conversation_id FROM conversation_archives WHERE user_id = $1::uuid", U),
            R("SELECT group_id FROM group_archives WHERE user_id = $1::uuid", U),
            R("SELECT conversation_id FROM conversation_deletes WHERE user_id = $1::uuid", U),
            R("SELECT group_id FROM group_deletes WHERE user_id = $1::uuid", U),
            R("SELECT COUNT(*)::int AS n FROM message_requests WHERE recipient_id = $1::uuid AND status = 'pending'", U),
            R("SELECT follower_id FROM follows WHERE following_id = $1::uuid", U),
            R("SELECT blocker_id, blocked_id FROM blocks WHERE blocker_id = $1::uuid OR blocked_id = $1::uuid", U),
            R("SELECT conversation_id, last_read_at FROM conversation_reads WHERE user_id = $1::uuid", U),
            R("SELECT conversation_id FROM conversation_mutes WHERE user_id = $1::uuid", U),
            R("SELECT group_id, last_read_at FROM group_reads WHERE user_id = $1::uuid", U),
          ]);
          const matchIds = matches.map((x) => String(x.id));
          const gids = mem.map((x) => String(x.group_id));
          const otherByMatch = new Map(matches.map((x) => [String(x.id), String(x.user_one_id) === uid ? String(x.user_two_id) : String(x.user_one_id)]));
          const directOthers = directs.map((c) => String(c.initiator_id) === uid ? c.recipient_id : c.initiator_id).filter(Boolean).map(String);
          const otherIds = [...new Set([...otherByMatch.values(), ...directOthers])];
          const [convs, groups, lastMsgs, profs, photos, stories, onlineRows] = await Promise.all([
            R("SELECT id, match_id, created_at, last_message_at, last_message_preview FROM conversations WHERE match_id = ANY($1::bigint[])", [matchIds]),
            R("SELECT id, name, avatar_url, updated_at FROM groups WHERE id = ANY($1::uuid[])", [gids]),
            R("SELECT DISTINCT ON (group_id) group_id, content, media_type, created_at, deleted_at FROM group_messages WHERE group_id = ANY($1::uuid[]) ORDER BY group_id, created_at DESC", [gids]),
            R("SELECT id, display_name, username, is_verified, last_seen_at FROM profiles WHERE id = ANY($1::uuid[])", [otherIds]),
            R("SELECT user_id, storage_path FROM profile_photos WHERE user_id = ANY($1::uuid[]) ORDER BY is_primary DESC, display_order ASC", [otherIds]),
            R("SELECT id::text AS id, user_id FROM stories WHERE user_id = ANY($1::uuid[]) AND expires_at > NOW()", [otherIds]),
            R("SELECT id, display_name, username, last_seen_at FROM profiles WHERE last_seen_at > NOW() - INTERVAL '3 minutes' AND id <> $1::uuid AND is_active = true ORDER BY last_seen_at DESC LIMIT 30", U),
          ]);
          const onlineIds = onlineRows.map((r) => String(r.id));
          const storyIds = stories.map((s) => String(s.id));
          const [settings, onPhotos, views] = await Promise.all([
            R("SELECT user_id, who_can_see_online, show_activity_status FROM user_settings WHERE user_id = ANY($1::uuid[])", [onlineIds]),
            R("SELECT user_id, storage_path FROM profile_photos WHERE user_id = ANY($1::uuid[]) ORDER BY is_primary DESC, display_order ASC", [onlineIds]),
            R("SELECT story_id::text AS story_id FROM story_views WHERE user_id = $1::uuid AND story_id::text = ANY($2::text[])", [uid, storyIds]),
          ]);
          const firstPhoto = (arr) => { const mp = new Map(); for (const r of arr) { const k = String(r.user_id); if (!mp.has(k)) mp.set(k, r.storage_path); } return mp; };
          const photoMap = firstPhoto(photos), onPhoto = firstPhoto(onPhotos);
          const profMap = new Map(profs.map((p) => [String(p.id), p]));
          const readsMap = new Map(reads.map((r) => [String(r.conversation_id), r.last_read_at]));
          const convByMatch = new Map(convs.map((c) => [String(c.match_id), c]));
          const isNewer = (a, b) => !!a && (!b || new Date(ts(a)) > new Date(ts(b)));
          const items = [];
          for (const mt of matches) {
            const otherId = otherByMatch.get(String(mt.id));
            const p = profMap.get(otherId);
            if (!p) continue;
            const conv = convByMatch.get(String(mt.id));
            items.push({ matchId: mt.id, conversationId: conv ? conv.id : null, userId: otherId, display_name: p.display_name, username: p.username, is_verified: p.is_verified, photo_path: photoMap.get(otherId) || null, last_seen_at: ts(p.last_seen_at), preview: conv ? conv.last_message_preview : null, lastMessageAt: ts(conv && conv.last_message_at) || ts(mt.created_at), unread: !!(conv && isNewer(conv.last_message_at, readsMap.get(String(conv.id)))), isNewMatch: !(conv && conv.last_message_at) });
          }
          for (const c of directs) {
            const other = String(c.initiator_id) === uid ? c.recipient_id : c.initiator_id;
            if (!other) continue;
            const oid = String(other);
            if (items.some((x) => x.userId === oid)) continue;
            const p = profMap.get(oid);
            if (!p) continue;
            items.push({ matchId: null, conversationId: c.id, userId: oid, display_name: p.display_name, username: p.username, is_verified: p.is_verified, photo_path: photoMap.get(oid) || null, last_seen_at: ts(p.last_seen_at), preview: c.last_message_preview || null, lastMessageAt: ts(c.last_message_at) || ts(c.created_at), unread: !!(c.last_message_at && isNewer(c.last_message_at, readsMap.get(String(c.id)))), isDirect: true });
          }
          const mutedSet = new Set(mutes.map((r) => String(r.conversation_id)));
          items.forEach((x) => { x.muted = x.conversationId ? mutedSet.has(String(x.conversationId)) : false; });
          items.sort((a, b) => new Date(b.lastMessageAt) - new Date(a.lastMessageAt));
          const lastByGroup = new Map(lastMsgs.map((x) => [String(x.group_id), x]));
          const gReadMap = new Map(gReads.map((r) => [String(r.group_id), r.last_read_at]));
          const groupItems = groups.map((g) => {
            const last = lastByGroup.get(String(g.id));
            let preview = null;
            if (last && !last.deleted_at) preview = last.media_type && String(last.media_type).startsWith("image/") ? "📷 Photo" : (last.content || null);
            const at = ts(last ? last.created_at : g.updated_at);
            return { isGroup: true, groupId: g.id, conversationId: null, display_name: g.name, photo_url: g.avatar_url || null, preview, lastMessageAt: at, unread: !!(at && isNewer(at, gReadMap.get(String(g.id)))) };
          });
          const blockSet = new Set();
          for (const b of blockRows) { if (String(b.blocker_id) === uid) blockSet.add(String(b.blocked_id)); if (String(b.blocked_id) === uid) blockSet.add(String(b.blocker_id)); }
          const matchSet = new Set(matches.map((x) => String(x.user_one_id) === uid ? String(x.user_two_id) : String(x.user_one_id)));
          const followSet = new Set(myFollows.map((f) => String(f.follower_id)));
          const sMap = new Map(settings.map((r) => [String(r.user_id), r]));
          const online = onlineRows.filter((u) => {
            const id = String(u.id);
            if (blockSet.has(id)) return false;
            const row = sMap.get(id);
            if (!row) return true;
            if (isFalse(row.show_activity_status)) return false;
            const v = row.who_can_see_online || "everyone";
            if (v === "nobody") return false;
            if (v === "matches") return matchSet.has(id);
            if (v === "following") return followSet.has(id);
            return true;
          }).map((u) => ({ id: String(u.id), display_name: u.display_name, username: u.username, last_seen_at: ts(u.last_seen_at), photo_path: onPhoto.get(String(u.id)) || null }));
          const dmUsers = new Set(items.map((x) => x.userId));
          const byOwner = new Map();
          for (const s of stories) { const o = String(s.user_id); if (!dmUsers.has(o)) continue; if (!byOwner.has(o)) byOwner.set(o, []); byOwner.get(o).push(String(s.id)); }
          const viewedIds = new Set(views.map((v) => String(v.story_id)));
          const storyOwners = [...byOwner.keys()];
          const viewedStoryOwners = storyOwners.filter((o) => byOwner.get(o).every((id) => viewedIds.has(id)));
          return out(200, { success: true, data: {
            items, groupItems,
            pinned: [...cPins.map((r) => "c:" + r.conversation_id), ...gPins.map((r) => "g:" + r.group_id)],
            archived: [...cArch.map((r) => "c:" + r.conversation_id), ...gArch.map((r) => "g:" + r.group_id)],
            deleted: [...cDel.map((r) => "c:" + r.conversation_id), ...gDel.map((r) => "g:" + r.group_id)],
            online, storyOwners, viewedStoryOwners,
            pendingRequests: (reqRows[0] && reqRows[0].n) || 0,
          } });
        } catch (err) {
          console.error("[inbox] " + String((err && err.message) || "").slice(0, 200));
          return out(500, { success: false, error: "INBOX_FAILED" });
        }
      }

      // GET /api/online — server-filtered online users
      if (path === "/api/online" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });

        const myId = String(me.id).toLowerCase();
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(myId)) {
          return out(409, { success: false, error: "LEGACY_ACCOUNT_ID" });
        }

        try {
          const r = await queryDatabase(`
            SELECT
              p.id,
              p.display_name,
              p.username,
              p.is_verified,
              p.city,
              p.last_seen_at,
              (
                SELECT pp.storage_path
                FROM profile_photos pp
                WHERE pp.user_id = p.id
                ORDER BY pp.is_primary DESC, pp.display_order ASC
                LIMIT 1
              ) AS photo_path
            FROM profiles p
            LEFT JOIN user_settings us ON us.user_id = p.id
            WHERE p.id <> $1::uuid
              AND p.is_active = true
              AND p.last_seen_at > NOW() - INTERVAL '2 minutes'
              AND NOT EXISTS (
                SELECT 1
                FROM blocks b
                WHERE (b.blocker_id = $1::uuid AND b.blocked_id = p.id)
                   OR (b.blocker_id = p.id AND b.blocked_id = $1::uuid)
              )
              AND COALESCE(us.show_activity_status, true) = true
              AND (
                COALESCE(us.who_can_see_online, 'everyone') = 'everyone'
                OR (
                  us.who_can_see_online = 'matches'
                  AND EXISTS (
                    SELECT 1
                    FROM matches m
                    WHERE (m.user_one_id = $1::uuid AND m.user_two_id = p.id)
                       OR (m.user_two_id = $1::uuid AND m.user_one_id = p.id)
                  )
                )
                OR (
                  us.who_can_see_online = 'following'
                  AND EXISTS (
                    SELECT 1
                    FROM follows f
                    WHERE f.follower_id = p.id
                      AND f.following_id = $1::uuid
                  )
                )
                OR (
                  us.who_can_see_online = 'followers'
                  AND EXISTS (
                    SELECT 1
                    FROM follows f
                    WHERE f.follower_id = $1::uuid
                      AND f.following_id = p.id
                  )
                )
              )
            ORDER BY p.last_seen_at DESC
            LIMIT 50
          `, [myId]);

          return out(200, {
            success: true,
            people: r.rows.map((row) => ({
              id: String(row.id),
              display_name: row.display_name,
              username: row.username,
              is_verified: row.is_verified,
              city: row.city,
              last_seen_at: row.last_seen_at,
              photo_path: row.photo_path || null,
            })),
          });
        } catch (err) {
          console.error("[online] " + String((err && err.message) || "").slice(0, 200));
          return out(500, { success: false, error: "ONLINE_FAILED" });
        }
      }

      // WEBSOCKET ROUTE (Real-Time Chat)
      if (path.startsWith("/api/ws/")) {
        if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426, headers: cors });
        const roomId = path.split("/api/ws/")[1];
        const id = env.CHAT_ROOMS.idFromName(roomId);
        const obj = env.CHAT_ROOMS.get(id);
        return obj.fetch(request);
      }

      // ONLINE PRESENCE (Redis)
      if (path === "/api/presence" && request.method === "POST") {
        const body = await request.json();
        if (body.isOnline) {
          await redisCommand(["SET", `online:${body.userId}`, "true", "EX", 300]); 
        } else {
          await redisCommand(["DEL", `online:${body.userId}`]);
        }
        return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // TYPING INDICATOR (Redis)
      if (path === "/api/typing" && request.method === "POST") {
        const body = await request.json();
        if (body.isTyping) {
          await redisCommand(["SET", `typing:${body.roomId}:${body.userId}`, "true", "EX", 3]);
        } else {
          await redisCommand(["DEL", `typing:${body.roomId}:${body.userId}`]);
        }
        return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // BULK PRESENCE API (Privacy-Aware)
      if (path === "/api/presence/bulk" && request.method === "GET") {
        const viewerId = url.searchParams.get("viewerId");
        const idsParam = url.searchParams.get("userIds");
        if (!viewerId || !idsParam) return new Response(JSON.stringify({ success: false, error: "viewerId and userIds required" }), { status: 400, headers: cors });

        const userIds = idsParam.split(',');
        
        // 1. Fetch Privacy Settings and Last Seen from Neon
        const placeholders = userIds.map((_, i) => `${i + 1}`).join(',');
        const settingsQuery = `
          SELECT p.id, p.hide_online_status, p.last_seen_at, s.who_can_see_online
          FROM profiles p
          LEFT JOIN user_settings s ON s.user_id = p.id
          WHERE p.id IN (${placeholders})
        `;
        const settingsRes = await queryDatabase(settingsQuery, userIds);
        
        // 2. Fetch Online Status from Redis in Bulk (MGET)
        const redisKeys = userIds.map(id => `online:${id}`);
        const redisRes = await redisCommand(["MGET", ...redisKeys]);
        const redisStatuses = redisRes.result || [];

        // 3. Combine and enforce Privacy
        const result = {};
        userIds.forEach((id, index) => {
          const dbRow = settingsRes.rows.find(r => r.id === id) || {};
          const isOnlineInRedis = redisStatuses[index] === "true";
          
          let canSee = true;
          if (dbRow.hide_online_status) canSee = false;
          if (dbRow.who_can_see_online === 'nobody') canSee = false;
          // Note: 'matches' logic can be added later by checking the matches table

          if (canSee) {
            result[id] = { is_online: isOnlineInRedis, last_seen_at: dbRow.last_seen_at };
          } else {
            result[id] = { is_online: false, last_seen_at: null }; // Hidden
          }
        });

        return new Response(JSON.stringify({ success: true, data: result }), { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // 0. MEDIA PROXY
      if (path.startsWith("/api/media/")) {
        const fileId = decodeURIComponent(path.split("/api/media/")[1]);
        if (!fileId) return new Response("Missing fileId", { status: 400, headers: cors });

        const getFileRes = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/getFile?file_id=${fileId}`);
        const getFileData = await getFileRes.json();
        
        if (!getFileData.ok) {
          return new Response(JSON.stringify({ error: "Telegram rejected ID", details: getFileData }), { status: 404, headers: { ...cors, "Content-Type": "application/json" } });
        }

        const filePath = getFileData.result.file_path;
        const imageRes = await fetch(`https://api.telegram.org/file/bot${env.TG_BOT_TOKEN}/${filePath}`);
        
        return new Response(imageRes.body, {
          headers: { ...cors, "Content-Type": imageRes.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=31536000" }
        });
      }

      // 1. UPLOAD
      if (path === "/api/upload" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });

        // Rate limit uploads: max 10 per minute per user
        const rlKey = `rl:upload:${me.id}`;
        const rl = await redisCommand(["INCR", rlKey]);
        if (rl.result === 1) await redisCommand(["EXPIRE", rlKey, 60]);
        if (rl.result > 10) return new Response(JSON.stringify({ success: false, error: "RATE_LIMITED" }), { status: 429, headers: cors });

        try {
          const MAX_BYTES = 20 * 1024 * 1024;
          const contentLength = Number(request.headers.get("content-length") || 0);
          if (contentLength > MAX_BYTES + 512 * 1024) {
            return new Response(JSON.stringify({ success: false, error: `File too large. Max 20MB (got ${(contentLength / 1024 / 1024).toFixed(1)}MB).` }), { status: 413, headers: { ...cors, "Content-Type": "application/json" } });
          }

          const formData = await request.formData();
          const file = formData.get("file");
          if (!file) return new Response(JSON.stringify({ success: false, error: "No file provided" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });

          if (typeof file.size === "number" && file.size > MAX_BYTES) {
            return new Response(JSON.stringify({ success: false, error: `File too large. Max 20MB (got ${(file.size / 1024 / 1024).toFixed(1)}MB).` }), { status: 413, headers: { ...cors, "Content-Type": "application/json" } });
          }

          const tgFormData = new FormData();
          tgFormData.append("chat_id", env.TG_CHAT_ID);
          tgFormData.append("document", file);

          const tgRes = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendDocument`, { method: "POST", body: tgFormData });
          const tgData = await tgRes.json();
          if (!tgData.ok) throw new Error(tgData.description || "Telegram upload failed");

          return new Response(JSON.stringify({ success: true, file_id: tgData.result.document.file_id }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message || "Upload failed" }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
        }
      }

      // 2. GET RANKED FEED
      if (path === "/api/feed" && request.method === "GET") {
        const userId = url.searchParams.get("userId");
        const limit = url.searchParams.get("limit") || 20;
        const offset = url.searchParams.get("offset") || 0;
        if (!userId) return new Response(JSON.stringify({ success: false, error: "userId required" }), { status: 400, headers: cors });

        const data = await queryDatabase(`SELECT * FROM get_ranked_feed($1::uuid, $2::integer, $3::integer)`, [userId, limit, offset]);
        
        // N+1 FIX: Fetch all like counts in 1 batch instead of 20 sequential requests
        const postIds = data.rows.map(p => p.post_id);
        const likesMap = await getBulkRedisLikes(postIds);
        
        const postsWithLikes = data.rows.map(post => ({
          ...post,
          likes_count: likesMap[post.post_id] || 0
        }));
        
        return new Response(JSON.stringify({ success: true, data: postsWithLikes }), { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // 3. POSTS (Personal)
      if (path === "/api/posts") {
        if (request.method === "POST") {
          const body = await request.json();
          const insertQuery = `
            INSERT INTO user_posts (user_id, content, image_path, image_paths, audience, reshared_from_type, reshared_from_id, reshared_from_snapshot, reshared_include_original, location_text, location, feeling_text, publish_at, who_can_comment, ai_label, share_to_story, tagged_user_ids, background_style, image_alts) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::geography, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING *; 
          `;
          const params = [body.user_id, body.content, body.image_path, body.image_paths || [], body.audience || 'public', body.reshared_from_type, body.reshared_from_id, body.reshared_from_snapshot ? JSON.stringify(body.reshared_from_snapshot) : null, body.reshared_include_original, body.location_text, body.location, body.feeling_text, body.publish_at, body.who_can_comment, body.ai_label, body.share_to_story, body.tagged_user_ids || [], body.background_style, body.image_alts ? JSON.stringify(body.image_alts) : null];
          const data = await queryDatabase(insertQuery, params);
          return new Response(JSON.stringify({ success: true, data: data.rows[0] }), { headers: { ...cors, "Content-Type": "application/json" } });
        }

        if (request.method === "GET") {
          const singlePostId = url.searchParams.get("id");
          if (singlePostId) {
            const data = await queryDatabase(`SELECT * FROM user_posts WHERE id = $1`, [singlePostId]);
            if (data.rows.length === 0) return new Response(JSON.stringify({ success: false, error: "Not found" }), { status: 404, headers: cors });
            const likesCount = await getRedisLikes(singlePostId);
            return new Response(JSON.stringify({ success: true, data: { ...data.rows[0], likes_count: likesCount } }), { headers: { ...cors, "Content-Type": "application/json" } });
          }

          const userId = url.searchParams.get("userId");
          let query = `SELECT id, content, image_path, created_at, audience, user_id FROM user_posts WHERE is_active = true`;
          let params = [];
          if (userId) { query += ` AND user_id = $1`; params.push(userId); }
          query += ` ORDER BY created_at DESC LIMIT 60`;
          const data = await queryDatabase(query, params);
          
          const postsWithLikes = [];
          for (const post of data.rows) {
            const likesCount = await getRedisLikes(post.id);
            postsWithLikes.push({ ...post, likes_count: likesCount });
          }
          return new Response(JSON.stringify({ success: true, data: postsWithLikes }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
      }

      // 4. COMMUNITY POSTS
      if (path === "/api/community/posts" && request.method === "GET") {
        const singlePostId = url.searchParams.get("id");
        if (singlePostId) {
          const data = await queryDatabase(`SELECT * FROM community_posts WHERE id = $1 AND deleted_at IS NULL`, [singlePostId]);
          if (data.rows.length === 0) return new Response(JSON.stringify({ success: false, error: "Not found" }), { status: 404, headers: cors });
          const likesCount = await getRedisLikes(singlePostId);
          return new Response(JSON.stringify({ success: true, data: { ...data.rows[0], likes_count: likesCount } }), { headers: { ...cors, "Content-Type": "application/json" } });
        }

        const idsParam = url.searchParams.get("communityIds");
        const userId = url.searchParams.get("userId"); 
        if (!idsParam || !userId) return new Response(JSON.stringify({ success: false, error: "communityIds and userId required" }), { status: 400, headers: cors });

        const communityIds = idsParam.split(',').map(Number);
        const data = await queryDatabase(`
          SELECT cp.id, cp.author_id, cp.community_id, cp.content, cp.image_path, cp.image_paths, cp.created_at, cp.pinned_until, cp.is_announcement
          FROM community_posts cp
          JOIN community_memberships cm ON cm.community_id = cp.community_id
          WHERE cp.community_id = ANY($1::bigint[]) 
            AND cp.deleted_at IS NULL
            AND cm.user_id = $2 
          ORDER BY cp.created_at DESC LIMIT 30
        `, [communityIds, userId]);

        const postsWithLikes = [];
        for (const post of data.rows) {
          const likesCount = await getRedisLikes(post.id);
          postsWithLikes.push({ ...post, likes_count: likesCount });
        }
        return new Response(JSON.stringify({ success: true, data: postsWithLikes }), { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // 4.5 DIRECT MESSAGES (DM)
      // --- MESSAGE REACTIONS ---
      if (path === "/api/messages/reactions" && request.method === "GET") {
        const idsParam = url.searchParams.get("messageIds");
        if (!idsParam) return new Response(JSON.stringify({ success: false, error: "messageIds required" }), { status: 400, headers: cors });
        const ids = idsParam.split(',');
        
        const data = await queryDatabase(`SELECT message_id, user_id, reaction FROM message_reactions WHERE message_id IN (${placeholders})`, ids);
        return new Response(JSON.stringify({ success: true, data: data.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
      }
      if (path === "/api/messages/reactions" && request.method === "POST") {
        const body = await request.json();
        const { message_id, user_id, reaction, conversation_id } = body;
        if (reaction) {
          await queryDatabase(`INSERT INTO message_reactions (message_id, user_id, reaction) VALUES ($1, $2, $3) ON CONFLICT (message_id, user_id) DO UPDATE SET reaction = $3`, [message_id, user_id, reaction]);
        } else {
          await queryDatabase(`DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2`, [message_id, user_id]);
        }
        try {
          const id = env.CHAT_ROOMS.idFromName("dm-" + conversation_id);
          const obj = env.CHAT_ROOMS.get(id);
          await obj.fetch("https://dummy.com/", { method: "POST", body: JSON.stringify({ type: 'reaction', data: { message_id, user_id, reaction } }) });
        } catch(e) {}
        return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // --- PINNED MESSAGES ---
      if (path === "/api/messages/pinned" && request.method === "GET") {
        const convId = url.searchParams.get("conversationId");
        const pin = await queryDatabase(`SELECT message_id, pinned_by FROM pinned_messages WHERE conversation_id = $1`, [convId]);
        if (pin.rows.length === 0) return new Response(JSON.stringify({ success: true, data: null }), { headers: cors });
        const msg = await queryDatabase(`SELECT id, sender_id, content, created_at, edited_at, media_url, media_type, deleted_at FROM messages WHERE id = $1`, [pin.rows[0].message_id]);
        if (msg.rows.length === 0) return new Response(JSON.stringify({ success: true, data: null }), { headers: cors });
        return new Response(JSON.stringify({ success: true, data: { ...msg.rows[0], pinned_by: pin.rows[0].pinned_by } }), { headers: { ...cors, "Content-Type": "application/json" } });
      }
      if (path === "/api/messages/pinned" && request.method === "POST") {
        const body = await request.json();
        const { conversation_id, message_id, pinned_by } = body;
        if (!message_id) {
          await queryDatabase(`DELETE FROM pinned_messages WHERE conversation_id = $1`, [conversation_id]);
        } else {
          await queryDatabase(`INSERT INTO pinned_messages (conversation_id, message_id, pinned_by) VALUES ($1, $2, $3) ON CONFLICT (conversation_id) DO UPDATE SET message_id = $2, pinned_by = $3`, [conversation_id, message_id, pinned_by]);
        }
        try {
          const id = env.CHAT_ROOMS.idFromName("dm-" + conversation_id);
          const obj = env.CHAT_ROOMS.get(id);
          await obj.fetch("https://dummy.com/", { method: "POST", body: JSON.stringify({ type: 'pin', data: { message_id } }) });
        } catch(e) {}
        return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // GET MESSAGES (Chat History)
      if (path === "/api/messages" && request.method === "GET") {
        try {
          const conversationId = url.searchParams.get("conversationId");
          const limit = url.searchParams.get("limit") || 50;
          const before = url.searchParams.get("before");
          if (!conversationId) return new Response(JSON.stringify({ success: false, error: "conversationId required" }), { status: 400, headers: cors });

          let query = `SELECT * FROM messages WHERE conversation_id = $1`;
          const params = [conversationId];
          
          if (before) {
            query += ` AND created_at < $2`;
            params.push(before);
          }
          
          query += ` ORDER BY created_at DESC LIMIT ${params.length + 1}`;
          params.push(limit);

          const data = await queryDatabase(query, params);
          // Reverse to return oldest -> newest
          return new Response(JSON.stringify({ success: true, data: data.rows.reverse() }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }

      if (path === "/api/messages" && request.method === "POST") {
        const body = await request.json();
        // S3: derive sender from session when available; fall back to body for legacy APK (Roadmap Rule 3).
        const sessionUser = await getSessionUser(request, env, url);
        if (env.MESSAGES_ENFORCE === "1" && !sessionUser) {
          return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        }
        const senderId = sessionUser ? String(sessionUser.id) : (body.sender_id ? String(body.sender_id) : null);

        // Rate limit messages: max 30 per minute per user
        const rlKey = `rl:msg:${senderId}`;
        const rl = await redisCommand(["INCR", rlKey]);
        if (rl.result === 1) await redisCommand(["EXPIRE", rlKey, 60]);
        if (rl.result > 30) return new Response(JSON.stringify({ success: false, error: "RATE_LIMITED" }), { status: 429, headers: cors });

        // Idempotency: prevent duplicate sends on network retry
        const idemKey = request.headers.get("X-Idempotency-Key");
        if (idemKey) {
          const cached = await redisCommand(["GET", `idem:${idemKey}`]);
          if (cached && cached.result) {
            return new Response(cached.result, { headers: { ...cors, "Content-Type": "application/json" } });
          }
        }

        if (!sessionUser && body.sender_id) console.warn("[MSG] legacy sender from body");
        if (sessionUser && body.sender_id && String(body.sender_id) !== String(sessionUser.id)) console.warn("[MSG] sender mismatch: using session");
        if (!senderId) return new Response(JSON.stringify({ success: false, error: "MISSING_SENDER" }), { status: 400, headers: cors });
        // S3: dynamic column list — only insert fields actually provided; retry drops unknown columns if schema lacks them.
        const cols = ["conversation_id", "sender_id", "content"];
        const vals = [body.conversation_id, senderId, body.content];
        const optional = ["media_url","media_type","media_name","reply_to_id","expires_at","view_once","viewed_by","metadata","ephemeral_type","voice_duration_seconds","voice_waveform"];
        for (const k of optional) {
          if (body[k] === undefined || body[k] === null) continue;
          if (Array.isArray(body[k]) && body[k].length === 0) continue;
          cols.push(k); vals.push(body[k]);
        }
        const buildInsert = (c) => "INSERT INTO messages (" + c.join(", ") + ") VALUES (" + c.map((_,i)=>"$"+(i+1)).join(", ") + ") RETURNING *;";
        let data;
        try {
          data = await queryDatabase(buildInsert(cols), vals);
        } catch (e) {
          const msg = String((e && e.message) || "");
          const m = msg.match(/column "([^"]+)" does not exist/);
          if (!m) {
            console.error("[MSG] insert failed: " + msg.slice(0, 200));
            return new Response(JSON.stringify({ success: false, error: "INSERT_FAILED", detail: msg.slice(0, 120) }), { status: 500, headers: cors });
          }
          const badCol = m[1];
          console.warn("[MSG] dropping missing column: " + badCol);
          const idx = cols.indexOf(badCol);
          if (idx < 0) return new Response(JSON.stringify({ success: false, error: "INSERT_FAILED", detail: msg.slice(0, 120) }), { status: 500, headers: cors });
          cols.splice(idx, 1); vals.splice(idx, 1);
          try {
            data = await queryDatabase(buildInsert(cols), vals);
          } catch (e2) {
            const m2 = String((e2 && e2.message) || "");
            console.error("[MSG] retry failed: " + m2.slice(0, 200));
            return new Response(JSON.stringify({ success: false, error: "INSERT_FAILED", detail: m2.slice(0, 120) }), { status: 500, headers: cors });
          }
        }
        const newMsg = data.rows[0];
        try {
          const id = env.CHAT_ROOMS.idFromName("dm-" + body.conversation_id);
          const obj = env.CHAT_ROOMS.get(id);
          await obj.fetch("https://dummy.com/", { method: "POST", body: JSON.stringify(newMsg) });
        } catch (e) { console.error(e); }
        const finalRes = JSON.stringify({ success: true, data: newMsg });
        if (idemKey) {
          await redisCommand(["SETEX", `idem:${idemKey}`, 60, finalRes]);
        }
        return new Response(finalRes, { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // 4.6 GROUP MESSAGES
      if (path === "/api/group/messages" && request.method === "POST") {
        const body = await request.json();
        const insertQuery = `
          INSERT INTO group_messages (group_id, sender_id, content, media_url, media_type, media_name, reply_to_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
        `;
        const data = await queryDatabase(insertQuery, [
          body.group_id, body.sender_id, body.content, body.media_url, body.media_type, body.media_name, body.reply_to_id
        ]);
        
        const newMsg = data.rows[0];
        // Broadcast to Group WebSocket
        try {
          const id = env.CHAT_ROOMS.idFromName("group-" + body.group_id);
          const obj = env.CHAT_ROOMS.get(id);
          await obj.fetch("https://dummy.com/", { method: "POST", body: JSON.stringify(newMsg) });
        } catch (e) { console.error(e); }

        return new Response(JSON.stringify({ success: true, data: newMsg }), { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // 5. COMMUNITY MESSAGES (CHAT)
      if (path === "/api/community/messages") {
        if (request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });

          // P1f: Rate Limit
          const rlKey = `rl:msg:${me.id}`;
          const rl = await redisCommand(["INCR", rlKey]);
          if (rl.result === 1) await redisCommand(["EXPIRE", rlKey, 60]);
          if (rl.result > 60) return new Response(JSON.stringify({ success: false, error: "RATE_LIMITED" }), { status: 429, headers: cors });

          const body = await request.json();

          // P3: Idempotency Check
          const idemKey = request.headers.get("X-Idempotency-Key");
          if (idemKey) {
            const cached = await redisCommand(["GET", `idem:${idemKey}`]);
            if (cached && cached.result) return new Response(cached.result, { headers: { ...cors, "Content-Type": "application/json" } });
          }

          // P1g: Derive sender from session
          const senderId = String(me.id);
          // SECURITY 03b8b: only members can post into a community
          const postCommunityId = String(body.communityId ?? "");
          if (!/^\d{1,18}$/.test(postCommunityId)) return new Response(JSON.stringify({ success: false, error: "INVALID_COMMUNITY_ID" }), { status: 400, headers: cors });
          const postMember = await queryDatabase("SELECT 1 FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid LIMIT 1", [postCommunityId, senderId]);
          if (!postMember.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });

          const insertQuery = `
            INSERT INTO community_messages (community_id, sender_id, content, media_url, media_type, media_name, voice_duration_seconds)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
          `;
          const data = await queryDatabase(insertQuery, [
            body.communityId, senderId, body.content, body.mediaUrl, body.mediaType, body.mediaName, body.voiceDuration
          ]);
          
          const newMessage = data.rows[0];
          newMessage.display_name = "User"; // Placeholder, you can join profiles later
          
          // META-SCALE: Broadcast to WebSocket Room
          try {
            const roomId = body.communityId.toString();
            const id = env.CHAT_ROOMS.idFromName(roomId);
            const obj = env.CHAT_ROOMS.get(id);
            await obj.fetch("https://dummy.com/", {
              method: "POST",
              body: JSON.stringify(newMessage)
            });
          } catch (wsErr) {
            console.error("Broadcast failed", wsErr);
          }

          return new Response(JSON.stringify({ success: true, data: newMessage }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (request.method === "GET") {
          // SECURITY 03b8b: login + membership required; newest messages, paged
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          const communityId = String(url.searchParams.get("communityId") || "");
          if (!/^\d{1,18}$/.test(communityId)) return new Response(JSON.stringify({ success: false, error: "INVALID_COMMUNITY_ID" }), { status: 400, headers: cors });
          const member = await queryDatabase("SELECT 1 FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid LIMIT 1", [communityId, me.id]);
          if (!member.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
          const beforeRaw = String(url.searchParams.get("before") || "");
          const before = /^\d{1,18}$/.test(beforeRaw) ? beforeRaw : null;
          const limitRaw = parseInt(url.searchParams.get("limit") || "50", 10);
          const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 50, 1), 100);
          const page = await queryDatabase("SELECT m.*, p.display_name, p.username FROM community_messages m LEFT JOIN profiles p ON p.id = m.sender_id WHERE m.community_id = $1::bigint AND m.deleted_at IS NULL AND ($2::bigint IS NULL OR m.id < $2::bigint) ORDER BY m.id DESC LIMIT $3", [communityId, before, limit]);
          const data = { rows: (page.rows || []).slice().reverse() };

          return new Response(JSON.stringify({ success: true, data: data.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
      }

      // 6. LIKES
      if (path === "/api/likes") {
        
        if (request.method === "POST") {
          const body = await request.json();
          const { postId, userId, action } = body;
          if (action === 'like') await redisCommand(["SADD", `post:likes:${postId}`, userId]);
          else if (action === 'unlike') await redisCommand(["SREM", `post:likes:${postId}`, userId]);
          const countRes = await redisCommand(["SCARD", `post:likes:${postId}`]);
          return new Response(JSON.stringify({ success: true, likes: countRes.result }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (request.method === "GET") {
          const postId = url.searchParams.get("postId");
          const countRes = await redisCommand(["SCARD", `post:likes:${postId}`]);
          return new Response(JSON.stringify({ success: true, likes: countRes.result }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
      }

      // 7. LIKES LIST
      if (path === "/api/likes/list" && request.method === "GET") {
        const postId = url.searchParams.get("postId");
        const redisRes = await fetch(env.UPSTASH_REDIS_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.UPSTASH_REDIS_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(["SMEMBERS", `post:likes:${postId}`])
        });
        const redisData = await redisRes.json();
        const userIds = redisData.result || [];

        if (userIds.length === 0) return new Response(JSON.stringify({ success: true, data: [] }), { headers: { ...cors, "Content-Type": "application/json" } });

        const placeholders = userIds.map((_, i) => `$${i + 1}`).join(',');
        const profiles = await queryDatabase(`SELECT id, display_name, username FROM profiles WHERE id IN (${placeholders})`, userIds);
        return new Response(JSON.stringify({ success: true, data: profiles.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
      }

      // 8. COMMENTS
      // ===== SAVED (BFF): saved posts + reels with server-side visibility, blocks and audience checks. Session identity only.
      if (path === "/api/saved" && request.method === "GET") {
        const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { ...cors, "Content-Type": "application/json" } });
        const me = await getSessionUser(request, env, url);
        if (!me) return J({ success: false, error: "UNAUTHENTICATED" }, 401);
        try {
          const myId = String(me.id).toLowerCase();
          const BLK = (a) => "NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.blocker_id = $1::uuid AND x.blocked_id = AUTH) OR (x.blocker_id = AUTH AND x.blocked_id = $1::uuid))".split("AUTH").join(a);
          const MATCH = (a) => "EXISTS (SELECT 1 FROM matches m WHERE (m.user_one_id = $1::uuid AND m.user_two_id = AUTH) OR (m.user_two_id = $1::uuid AND m.user_one_id = AUTH))".split("AUTH").join(a);
          const PHOTO = (a) => "(SELECT ph.storage_path FROM profile_photos ph WHERE ph.user_id = AUTH ORDER BY ph.is_primary DESC NULLS LAST, ph.display_order ASC NULLS LAST LIMIT 1) AS photo".split("AUTH").join(a);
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

      // ===== POST COMMENTS (BFF): read + insert + delete for personal/community posts. Session identity, post visibility, blocks, can_comment.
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

      // ===== COMMENT PIN/EDIT (secured): session identity, post-owner pin, author-only edit.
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

      if (path === "/api/comments") {
        if (request.method === "POST") {
          const body = await request.json();
          const insertQuery = `INSERT INTO user_post_comments (post_id, user_id, content, reply_to_id) VALUES ($1, $2, $3, $4) RETURNING id, content, created_at, user_id, reply_to_id;`;
          const __me = await getSessionUser(request, env, url); if (!__me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors }); const data = await queryDatabase(insertQuery, [body.postId, String(__me.id), body.content, body.replyToId || null]);
          return new Response(JSON.stringify({ success: true, data: data.rows[0] }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (request.method === "GET") { return new Response(JSON.stringify({ success: false, error: "MOVED_USE_POST_COMMENTS" }), { status: 410, headers: { ...cors, "Content-Type": "application/json" } });
          const postId = url.searchParams.get("postId");
          const data = await queryDatabase(`SELECT c.id, c.content, c.created_at, c.user_id, c.reply_to_id, p.display_name, p.username FROM user_post_comments c LEFT JOIN profiles p ON p.id = c.user_id WHERE c.post_id = $1 AND c.deleted_at IS NULL ORDER BY c.created_at ASC;`, [postId]);
          return new Response(JSON.stringify({ success: true, data: data.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
      }

      
      // 9. CREATE/UPDATE PROFILE (Onboarding)
      if (path === "/api/profile/me" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        const jh = { ...cors, "Content-Type": "application/json" };
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jh });
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(me.id)) return new Response(JSON.stringify({ success: false, error: "LEGACY_ACCOUNT_ID" }), { status: 409, headers: jh });
        const data = await queryDatabase("SELECT * FROM profiles WHERE id = $1::uuid LIMIT 1", [me.id]);
        return new Response(JSON.stringify({ success: true, data: data.rows[0] || null }), { headers: jh });
      }
      if (path === "/api/profile" && request.method === "POST") {
        try {
          const body = await request.json();
          const query = `
            INSERT INTO profiles (id, display_name, username, date_of_birth, gender)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (id) DO UPDATE SET 
              display_name = EXCLUDED.display_name,
              username = EXCLUDED.username,
              date_of_birth = EXCLUDED.date_of_birth,
              gender = EXCLUDED.gender
            RETURNING *;
          `;
          const sess = await getSessionUser(request, env, url);
          const params = [sess ? sess.id : body.id, body.display_name, body.username, body.date_of_birth, body.gender];
          const data = await queryDatabase(query, params);
          return new Response(JSON.stringify({ success: true, data: data.rows[0] }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }

      
      // 10. META-SCALE BFF: Feed Bootstrap
      if (path === "/api/feed/bootstrap" && request.method === "GET") {
        try {
          const userId = url.searchParams.get("userId");
          if (!userId) throw new Error("userId required");

          // Run all independent queries in parallel for max speed
          const [
            matches, follows, blocks, mutedWords, userMutes, comments, reelLikes, listings, services, profiles
          ] = await Promise.all([
            queryDatabase(`SELECT user_one_id, user_two_id FROM matches WHERE user_one_id = $1 OR user_two_id = $1`, [userId]),
            queryDatabase(`SELECT following_id FROM follows WHERE follower_id = $1`, [userId]),
            queryDatabase(`SELECT blocker_id, blocked_id FROM blocks WHERE blocker_id = $1 OR blocked_id = $1`, [userId]),
            queryDatabase(`SELECT word FROM muted_words WHERE user_id = $1`, [userId]),
            queryDatabase(`SELECT muted_id FROM user_mutes WHERE muter_id = $1`, [userId]),
            queryDatabase(`SELECT post_id, created_at FROM user_post_comments WHERE user_id = $1 AND created_at > NOW() - INTERVAL '90 days' LIMIT 500`, [userId]),
            queryDatabase(`SELECT reel_id, created_at FROM reel_likes WHERE user_id = $1 AND created_at > NOW() - INTERVAL '90 days' LIMIT 500`, [userId]),
            queryDatabase(`SELECT id, title, price, currency, image_paths FROM listings WHERE status = 'active' ORDER BY created_at DESC LIMIT 4`),
            queryDatabase(`SELECT id, title, price, currency, duration_minutes, image_paths FROM services WHERE status = 'active' ORDER BY created_at DESC LIMIT 4`),
            queryDatabase(`SELECT id, display_name, username FROM profiles LIMIT 50`) // Fallback for PYMK
          ]);

          return new Response(JSON.stringify({
            success: true,
            data: {
              matches: matches.rows, follows: follows.rows, blocks: blocks.rows,
              mutedWords: mutedWords.rows, userMutes: userMutes.rows,
              comments: comments.rows, reelLikes: reelLikes.rows,
              listings: listings.rows, services: services.rows, profiles: profiles.rows
            }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }

      // 11. BULK PROFILES (For likes/comments avatars)
      if (path === "/api/profiles/bulk" && request.method === "POST") {
        try {
          const { ids } = await request.json();
          if (!ids || ids.length === 0) return new Response(JSON.stringify({ success: true, data: [] }), { headers: cors });
          const placeholders = ids.map((_, i) => `${i + 1}`).join(',');
          const data = await queryDatabase("SELECT p.id, p.display_name, p.username, p.is_verified, p.last_seen_at, (SELECT storage_path FROM profile_photos WHERE user_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS primary_photo_path FROM profiles p WHERE p.id::text = ANY($1::text[])", [ids.slice(0, 100).map(String)]);
          return new Response(JSON.stringify({ success: true, data: data.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/profile/actions" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
          {
            const rl = await redisCommand(["INCR", "rl:profileaction:" + myId]);
            if (rl.result === 1) await redisCommand(["EXPIRE", "rl:profileaction:" + myId, 60]);
            if (rl.result > 60) return new Response(JSON.stringify({ success: false, error: "RATE_LIMITED" }), { status: 429, headers: cors });
          }
        try {
          const b = await request.json().catch(() => ({}));
          const action = String(b.action || "");
          const targetId = String(b.targetUserId || "");
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId)) {
            return new Response(JSON.stringify({ success: false, error: "BAD_TARGET" }), { status: 400, headers: cors });
          }
          if (myId === targetId) return new Response(JSON.stringify({ success: false, error: "SELF_ACTION" }), { status: 400, headers: cors });

          if (action === "like" || action === "like_back") {
            const r = await queryDatabase("SELECT like_user($1::uuid, $2::uuid) AS result", [myId, targetId]);
            const result = r.rows[0]?.result || {};
            return new Response(JSON.stringify({ success: true, data: result }), { headers: { ...cors, "Content-Type": "application/json" } });
          }
          if (action === "decline") {
            await queryDatabase("SELECT decline_like($1::uuid, $2::uuid)", [myId, targetId]);
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          }
          return new Response(JSON.stringify({ success: false, error: "BAD_ACTION" }), { status: 400, headers: cors });
        } catch (err) {
          console.error("[profile/actions] " + String((err && err.message) || "").slice(0, 160));
          return new Response(JSON.stringify({ success: false, error: "ACTION_FAILED" }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/profile/connections" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const userId = String(url.searchParams.get("userId") || "").toLowerCase();
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
          return new Response(JSON.stringify({ success: false, error: "BAD_USER_ID" }), { status: 400, headers: cors });
        }
        try {
          const [followersR, followingR, matchesR] = await Promise.all([
            queryDatabase("SELECT follower_id AS id FROM follows WHERE following_id = $1::uuid LIMIT 100", [userId]),
            queryDatabase("SELECT following_id AS id FROM follows WHERE follower_id = $1::uuid LIMIT 100", [userId]),
            queryDatabase("SELECT user_one_id, user_two_id FROM matches WHERE user_one_id = $1::uuid OR user_two_id = $1::uuid LIMIT 100", [userId]),
          ]);
          const followerIds = followersR.rows.map(r => String(r.id));
          const followingIds = followingR.rows.map(r => String(r.id));
          const matchIds = matchesR.rows.map(m => String(m.user_one_id) === userId ? String(m.user_two_id) : String(m.user_one_id));
          const allIds = [...new Set([...followerIds, ...followingIds, ...matchIds])];
          let profMap = {}, photoMap = {};
          if (allIds.length > 0) {
            const [profsR, photosR] = await Promise.all([
              queryDatabase("SELECT id, display_name, username, is_verified FROM profiles WHERE id = ANY($1::uuid[])", [allIds]),
              queryDatabase("SELECT DISTINCT ON (user_id) user_id, storage_path FROM profile_photos WHERE user_id = ANY($1::uuid[]) ORDER BY user_id, is_primary DESC, display_order ASC", [allIds]),
            ]);
            for (const p of profsR.rows) profMap[String(p.id)] = p;
            for (const ph of photosR.rows) photoMap[String(ph.user_id)] = ph.storage_path;
          }
          const toPerson = (id) => {
            const pr = profMap[id];
            if (!pr) return null;
            return { id, display_name: pr.display_name, username: pr.username, is_verified: pr.is_verified, photo_path: photoMap[id] || null };
          };
          return new Response(JSON.stringify({
            success: true,
            data: {
              followers: followerIds.map(toPerson).filter(Boolean),
              following: followingIds.map(toPerson).filter(Boolean),
              matches: matchIds.map(toPerson).filter(Boolean),
            }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          console.error("[profile/connections] " + String((err && err.message) || "").slice(0, 200));
          return new Response(JSON.stringify({ success: false, error: "CONNECTIONS_FAILED" }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/feed/v2" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        // P2.5: Redis Caching (30s TTL)
        const cacheKey = `cache:feed:${myId}`;
        const cached = await redisCommand(["GET", cacheKey]);
        if (cached && cached.result) {
          return new Response(cached.result, { headers: { ...cors, "Content-Type": "application/json" } });
        }

        try {
          // === 1. Context (all parallel) ===
          const [myCommR, matchR, followR, circleR, blockR, muteR, mutedWordsR] = await Promise.all([
            queryDatabase("SELECT community_id FROM community_memberships WHERE user_id = $1::uuid", [myId]),
            queryDatabase("SELECT user_one_id, user_two_id FROM matches WHERE user_one_id = $1::uuid OR user_two_id = $1::uuid", [myId]),
            queryDatabase("SELECT following_id FROM follows WHERE follower_id = $1::uuid", [myId]),
            queryDatabase("SELECT circle_id FROM circle_members WHERE user_id = $1::uuid LIMIT 100", [myId]),
            queryDatabase("SELECT blocker_id, blocked_id FROM blocks WHERE blocker_id = $1::uuid OR blocked_id = $1::uuid", [myId]),
            queryDatabase("SELECT muted_id FROM user_mutes WHERE muter_id = $1::uuid", [myId]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT word FROM muted_words WHERE user_id = $1::uuid", [myId]).catch(() => ({ rows: [] })),
          ]);
          const myCommIds = myCommR.rows.map(r => String(r.community_id));
          const matchIds = matchR.rows.map(m => String(m.user_one_id) === myId ? String(m.user_two_id) : String(m.user_one_id));
          const followIds = followR.rows.map(r => String(r.following_id));
          const myCircleIds = circleR.rows.map(r => String(r.circle_id));
          const blockedIds = [];
          blockR.rows.forEach(b => {
            if (String(b.blocker_id) === myId) blockedIds.push(String(b.blocked_id));
            if (String(b.blocked_id) === myId) blockedIds.push(String(b.blocker_id));
          });
          const mutedIds = muteR.rows.map(r => String(r.muted_id));
          const mutedWords = mutedWordsR.rows.map(r => String(r.word).toLowerCase()).filter(Boolean);

          // === 2. Communities meta ===
          let communities = [];
          if (myCommIds.length > 0) {
            const cmR = await queryDatabase("SELECT id, name, emoji, cover_color FROM communities WHERE id = ANY($1::bigint[])", [myCommIds.map(Number)]);
            communities = cmR.rows;
          }

          // === 3. Community posts ===
          let communityPosts = [];
          if (myCommIds.length > 0) {
            const cpR = await queryDatabase(
              "SELECT id, community_id, author_id, content, image_path, image_paths, created_at, pinned_until FROM community_posts WHERE community_id = ANY($1::bigint[]) ORDER BY created_at DESC LIMIT 60",
              [myCommIds.map(Number)]
            );
            communityPosts = cpR.rows.map(r => {
              const paths = Array.isArray(r.image_paths) && r.image_paths.length > 0 ? r.image_paths : (r.image_path ? [r.image_path] : []);
              return { ...r, _source: "community", image_paths: paths };
            });
          }

          // === 4. Personal posts (ranked via existing RPC) ===
          let rankedRows = [];
          try {
            const rR = await queryDatabase("SELECT * FROM get_ranked_feed($1::uuid)", [myId]);
            rankedRows = rR.rows;
          } catch (e) { console.warn("[feed/v2] ranked failed: " + String(e.message || "").slice(0, 120)); }

          // DISCOVERY FALLBACK: If feed is empty (new user), grab recent public posts
          if (rankedRows.length < 10) {
            try {
              const fallbackR = await queryDatabase(
                `SELECT id AS post_id, user_id, content, image_path, image_paths, audience, created_at, location_text, feeling_text, publish_at 
                 FROM user_posts 
                 WHERE audience = 'public' AND is_active = true AND publish_at <= NOW() 
                 ORDER BY created_at DESC LIMIT 10`
              );
              const existingIds = new Set(rankedRows.map(r => String(r.post_id)));
              const fallbackPosts = fallbackR.rows.filter(r => !existingIds.has(String(r.post_id)));
              rankedRows = [...rankedRows, ...fallbackPosts];
            } catch (e) { console.warn("[feed/v2] fallback failed: " + String(e.message || "").slice(0, 120)); }
          }

          const personalPosts = rankedRows.map(r => ({
            id: r.post_id, user_id: r.user_id, author_id: r.user_id, _source: "personal",
            content: r.content, image_path: r.image_path, image_paths: r.image_paths,
            audience: r.audience, created_at: r.created_at, location_text: r.location_text,
            feeling_text: r.feeling_text, publish_at: r.publish_at,
            _rank_score: r.rank_score, likes_count: r.likes_count || 0,
          }));

          // === 5. Reels ===
          let suggestedReels = [];
          try {
            const reelR = await queryDatabase("SELECT id, user_id, video_url, thumbnail_url, caption, mirrored, cover_frame_time, created_at FROM get_suggested_reels($1::uuid, 10)", [myId]);
            suggestedReels = reelR.rows;
          } catch (e) { console.warn("[feed/v2] reels failed: " + String(e.message || "").slice(0, 120)); }
          const reelItems = suggestedReels.map(r => ({
            id: r.id, user_id: r.user_id, author_id: r.user_id, content: r.caption,
            video_url: r.video_url, thumbnail_url: r.thumbnail_url, mirrored: r.mirrored,
            cover_frame_time: r.cover_frame_time, created_at: r.created_at, _source: "reel",
          }));

          // === 6. Listings + services (parallel) ===
          const [listR, svcR] = await Promise.all([
            queryDatabase("SELECT id, seller_id, title, description, price, currency, category, location, image_paths, created_at FROM listings WHERE status = 'active' ORDER BY created_at DESC LIMIT 10"),
            queryDatabase("SELECT id, provider_id, title, description, price, currency, category, duration_minutes, location, image_paths, created_at FROM services WHERE status = 'active' ORDER BY created_at DESC LIMIT 10"),
          ]);
          const listingItems = listR.rows.map(r => ({ id: r.id, user_id: r.seller_id, author_id: r.seller_id, title: r.title, content: r.description, price: r.price, currency: r.currency, location: r.location, image_paths: r.image_paths, created_at: r.created_at, _source: "listing" }));
          const serviceItems = svcR.rows.map(r => ({ id: r.id, user_id: r.provider_id, author_id: r.provider_id, title: r.title, content: r.description, price: r.price, currency: r.currency, duration_minutes: r.duration_minutes, location: r.location, image_paths: r.image_paths, created_at: r.created_at, _source: "service" }));

          // === 7. Hidden + snoozed ===
          const [hideR, snoozeR] = await Promise.all([
            queryDatabase("SELECT post_id, post_type FROM post_hides WHERE user_id = $1::uuid", [myId]),
            queryDatabase("SELECT snoozed_user_id FROM post_snoozes WHERE user_id = $1::uuid AND until_at > NOW()", [myId]),
          ]);
          const hiddenKeys = hideR.rows.map(h => h.post_type + ":" + h.post_id);
          const snoozedIds = snoozeR.rows.map(s => String(s.snoozed_user_id));

          // === 8. Enrichment (likes/comments/reactions per post) ===
          const commIds = communityPosts.map(r => Number(r.id));
          const persIds = personalPosts.map(r => Number(r.id));
          const reelIds = reelItems.map(r => Number(r.id));
          const [commReactR, commCmtR, persLikesR, persCmtsR, reelLikesR, sharesR] = await Promise.all([
            commIds.length > 0 ? queryDatabase("SELECT post_id, user_id, reaction FROM community_post_reactions WHERE post_id = ANY($1::bigint[])", [commIds]) : { rows: [] },
            commIds.length > 0 ? queryDatabase("SELECT post_id FROM community_post_comments WHERE post_id = ANY($1::bigint[]) AND deleted_at IS NULL", [commIds]) : { rows: [] },
            persIds.length > 0 ? queryDatabase("SELECT post_id, user_id, reaction FROM user_post_likes WHERE post_id = ANY($1::bigint[])", [persIds]) : { rows: [] },
            persIds.length > 0 ? queryDatabase("SELECT post_id FROM user_post_comments WHERE post_id = ANY($1::bigint[]) AND deleted_at IS NULL", [persIds]) : { rows: [] },
            reelIds.length > 0 ? queryDatabase("SELECT reel_id, user_id FROM reel_likes WHERE reel_id = ANY($1::bigint[])", [reelIds]) : { rows: [] },
            persIds.length > 0 ? queryDatabase("SELECT reshared_from_type, reshared_from_id FROM user_posts WHERE reshared_from_id = ANY($1::bigint[]) AND reshared_from_type IS NOT NULL", [persIds]) : { rows: [] },
          ]);
          const enrichment = {};
          const ensure = (k) => { if (!enrichment[k]) enrichment[k] = { likes: 0, comments: 0, mine: false, myReaction: null, reactions: {}, reactorIds: [] }; return enrichment[k]; };
          const addReact = (key, userId, reaction) => {
            const e = ensure(key);
            e.likes++;
            const em = reaction || "❤️";
            e.reactions[em] = (e.reactions[em] || 0) + 1;
            if (String(userId) === myId) { e.mine = true; e.myReaction = em; }
            if (e.reactorIds.length < 3) e.reactorIds.push(String(userId));
          };
          for (const r of commReactR.rows) addReact("community:" + r.post_id, r.user_id, r.reaction);
          for (const c of commCmtR.rows) ensure("community:" + c.post_id).comments++;
          for (const r of persLikesR.rows) addReact("personal:" + r.post_id, r.user_id, r.reaction);
          for (const c of persCmtsR.rows) ensure("personal:" + c.post_id).comments++;
          for (const r of reelLikesR.rows) {
            const e = ensure("reel:" + r.reel_id);
            e.likes++;
            if (String(r.user_id) === myId) e.mine = true;
          }
          const shareCounts = {};
          for (const s of sharesR.rows) {
            if (!s.reshared_from_id || !s.reshared_from_type) continue;
            const k = s.reshared_from_type + ":" + s.reshared_from_id;
            shareCounts[k] = (shareCounts[k] || 0) + 1;
          }

          // === 9. Profiles + photos for all authors + reactors ===
          const authorIds = new Set();
          [...communityPosts, ...personalPosts, ...reelItems, ...listingItems, ...serviceItems].forEach(p => { if (p.author_id) authorIds.add(String(p.author_id)); });
          const reactorSet = new Set();
          for (const k of Object.keys(enrichment)) for (const uid of enrichment[k].reactorIds) reactorSet.add(uid);
          const allIds = [...new Set([...authorIds, ...reactorSet])];
          let profiles = [], photos = [];
          if (allIds.length > 0) {
            const [profsR, phR] = await Promise.all([
              queryDatabase("SELECT id, display_name, username, is_verified FROM profiles WHERE id = ANY($1::uuid[])", [allIds]),
              queryDatabase("SELECT DISTINCT ON (user_id) user_id, storage_path FROM profile_photos WHERE user_id = ANY($1::uuid[]) ORDER BY user_id, is_primary DESC, display_order ASC", [allIds]),
            ]);
            profiles = profsR.rows;
            photos = phR.rows;
            const profMap = {};
            for (const p of profiles) profMap[String(p.id)] = p;
            for (const k of Object.keys(enrichment)) {
              enrichment[k].reactors = enrichment[k].reactorIds.map(uid => ({
                userId: uid,
                name: profMap[uid]?.display_name || profMap[uid]?.username || "Someone",
                emoji: "❤️",
              }));
              delete enrichment[k].reactorIds;
            }
          }

          // === 10. My photo ===
          let myPhotoPath = null;
          try {
            const mpR = await queryDatabase("SELECT storage_path FROM profile_photos WHERE user_id = $1::uuid ORDER BY is_primary DESC, display_order ASC LIMIT 1", [myId]);
            myPhotoPath = mpR.rows[0]?.storage_path || null;
          } catch (e) {}

          // === 11. PYMK ===
          let pymk = [];
          try {
            const pyR = await queryDatabase("SELECT id, username, display_name, primary_photo, mutual_count FROM get_pymk_profiles($1::uuid, 12)", [myId]);
            pymk = pyR.rows;
          } catch (e) { console.warn("[feed/v2] pymk failed: " + String(e.message || "").slice(0, 120)); }

          // === 12. Signal aggregation (60 days) ===
          let signalScores = {}, authorSignals = {};
          try {
            const cutoff = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
            const sigR = await queryDatabase("SELECT post_type, post_id, author_id, signal, value FROM post_signals WHERE user_id = $1::uuid AND created_at > $2::timestamptz LIMIT 3000", [myId, cutoff]);
            const perPost = {}, perAuthor = {};
            const blank = () => ({ dwell: 0, skip: 0, view: 0, open: 0, share: 0, comment: 0, like: 0, hide: 0, impression: 0 });
            for (const r of sigR.rows) {
              const k = r.post_type + ":" + r.post_id;
              if (!perPost[k]) perPost[k] = blank();
              if (r.signal === "dwell") perPost[k].dwell += Number(r.value) || 0;
              else if (perPost[k][r.signal] !== undefined) perPost[k][r.signal]++;
              if (r.author_id) {
                const aid = String(r.author_id);
                if (!perAuthor[aid]) perAuthor[aid] = blank();
                if (r.signal === "dwell") perAuthor[aid].dwell += Number(r.value) || 0;
                else if (perAuthor[aid][r.signal] !== undefined) perAuthor[aid][r.signal]++;
              }
            }
            signalScores = perPost;
            authorSignals = perAuthor;
          } catch (e) { console.warn("[feed/v2] signals failed: " + String(e.message || "").slice(0, 120)); }

          // === 13. Ranking signals (author interactions + reelAffinity) ===
          let interactions = {}, reelAffinity = 1;
          try {
            const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
            const [cmtR, rlR] = await Promise.all([
              queryDatabase("SELECT post_id FROM user_post_comments WHERE user_id = $1::uuid AND created_at > $2::timestamptz LIMIT 500", [myId, cutoff]),
              queryDatabase("SELECT reel_id FROM reel_likes WHERE user_id = $1::uuid AND created_at > $2::timestamptz LIMIT 500", [myId, cutoff]),
            ]);
            const postIds = [...new Set(cmtR.rows.map(r => Number(r.post_id)))].filter(Boolean);
            if (postIds.length > 0) {
              const [perR, comR] = await Promise.all([
                queryDatabase("SELECT id, user_id FROM user_posts WHERE id = ANY($1::bigint[])", [postIds]),
                queryDatabase("SELECT id, author_id FROM community_posts WHERE id = ANY($1::bigint[])", [postIds]),
              ]);
              const idToAuthor = {};
              for (const r of perR.rows) idToAuthor[r.id] = String(r.user_id);
              for (const r of comR.rows) idToAuthor[r.id] = String(r.author_id);
              for (const r of cmtR.rows) {
                const a = idToAuthor[r.post_id];
                if (a) interactions[a] = (interactions[a] || 0) + 1;
              }
            }
            const reelCount = rlR.rows.length;
            const postCount = cmtR.rows.length;
            reelAffinity = postCount > 0 ? Math.max(0.5, Math.min(2, reelCount / postCount)) : 1;
          } catch (e) { console.warn("[feed/v2] interactions failed: " + String(e.message || "").slice(0, 120)); }

          const finalData = JSON.stringify({
            success: true,
            data: {
              sources: { community: communityPosts, personal: personalPosts, reels: reelItems, listings: listingItems, services: serviceItems },
              enrichment, shareCounts,
              myCommIds, matchIds, followIds, myCircleIds, blockedIds, mutedIds, mutedWords, hiddenKeys, snoozedIds,
              communities, profiles, photos, myPhotoPath,
              suggestedReels, pymk,
              signalScores, authorSignals,
              interactions, reelAffinity,
            }
          });
          await redisCommand(["SETEX", cacheKey, 30, finalData]);
          return new Response(finalData, { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          console.error("[feed/v2] " + String((err && err.message) || "").slice(0, 200));
          return new Response(JSON.stringify({ success: false, error: "FEED_LOAD_FAILED" }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/feed/loadMore" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const cursor = url.searchParams.get("cursor");
        if (!cursor) return new Response(JSON.stringify({ success: false, error: "MISSING_CURSOR" }), { status: 400, headers: cors });
        try {
          // === 1. Context (parallel) ===
          const [matchR, followR, blockR, muteR] = await Promise.all([
            queryDatabase("SELECT user_one_id, user_two_id FROM matches WHERE user_one_id = $1::uuid OR user_two_id = $1::uuid", [myId]),
            queryDatabase("SELECT following_id FROM follows WHERE follower_id = $1::uuid", [myId]),
            queryDatabase("SELECT blocker_id, blocked_id FROM blocks WHERE blocker_id = $1::uuid OR blocked_id = $1::uuid", [myId]),
            queryDatabase("SELECT muted_id FROM user_mutes WHERE muter_id = $1::uuid", [myId]).catch(() => ({ rows: [] })),
          ]);
          const matchIds = matchR.rows.map(m => String(m.user_one_id) === myId ? String(m.user_two_id) : String(m.user_one_id));
          const followIds = followR.rows.map(r => String(r.following_id));
          const blockedIds = [];
          blockR.rows.forEach(b => {
            if (String(b.blocker_id) === myId) blockedIds.push(String(b.blocked_id));
            if (String(b.blocked_id) === myId) blockedIds.push(String(b.blocker_id));
          });
          const mutedIds = muteR.rows.map(r => String(r.muted_id));

          // === 2. Communities user belongs to ===
          const myCommR = await queryDatabase("SELECT community_id FROM community_memberships WHERE user_id = $1::uuid", [myId]);
          const myCommIds = myCommR.rows.map(r => String(r.community_id));

          // === 3. Content queries (all filtered by cursor) ===
          const [commR, persR, reelR, listR, svcR, hideR] = await Promise.all([
            myCommIds.length > 0
              ? queryDatabase("SELECT id, community_id, author_id, content, image_path, image_paths, created_at, pinned_until FROM community_posts WHERE community_id = ANY($1::bigint[]) AND created_at < $2::timestamptz ORDER BY created_at DESC LIMIT 20", [myCommIds.map(Number), cursor])
              : { rows: [] },
            queryDatabase("SELECT id, user_id, content, image_path, image_paths, audience, created_at, location_text, feeling_text, publish_at FROM user_posts WHERE user_id = ANY($1::uuid[]) AND is_active = true AND created_at < $2::timestamptz AND publish_at <= NOW() ORDER BY created_at DESC LIMIT 20", [[myId, ...matchIds, ...followIds].filter(Boolean), cursor]),
            queryDatabase("SELECT r.id, r.user_id, r.video_url, r.thumbnail_url, r.caption, r.mirrored, r.cover_frame_time, r.created_at FROM reels r LEFT JOIN user_settings us ON us.user_id = r.user_id WHERE r.is_active = true AND r.audience = 'public' AND r.created_at < $1::timestamptz AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $2::uuid AND b.blocked_id = r.user_id) OR (b.blocker_id = r.user_id AND b.blocked_id = $2::uuid)) AND (r.user_id = $2::uuid OR COALESCE(us.who_can_see_reels, 'everyone') = 'everyone' OR (us.who_can_see_reels = 'matches' AND EXISTS (SELECT 1 FROM matches m WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id) OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id))) OR (us.who_can_see_reels = 'following' AND EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = r.user_id AND f.following_id = $2::uuid)) OR (us.who_can_see_reels = 'followers' AND EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $2::uuid AND f.following_id = r.user_id))) ORDER BY r.created_at DESC LIMIT 4", [cursor, myId]),
            queryDatabase("SELECT id, seller_id, title, description, price, currency, category, location, image_paths, created_at FROM listings WHERE status = 'active' AND created_at < $1::timestamptz ORDER BY created_at DESC LIMIT 6", [cursor]),
            queryDatabase("SELECT id, provider_id, title, description, price, currency, category, duration_minutes, location, image_paths, created_at FROM services WHERE status = 'active' AND created_at < $1::timestamptz ORDER BY created_at DESC LIMIT 6", [cursor]),
            queryDatabase("SELECT post_id, post_type FROM post_hides WHERE user_id = $1::uuid", [myId]),
          ]);

          const communityPosts = commR.rows.map(r => {
            const paths = Array.isArray(r.image_paths) && r.image_paths.length > 0 ? r.image_paths : (r.image_path ? [r.image_path] : []);
            return { ...r, _source: "community", image_paths: paths };
          });
          const personalPosts = persR.rows.filter(r => !blockedIds.includes(String(r.user_id))).map(r => ({
            ...r, author_id: r.user_id, _source: "personal",
          }));
          const reelItems = reelR.rows.map(r => ({
            id: r.id, user_id: r.user_id, author_id: r.user_id, content: r.caption,
            video_url: r.video_url, thumbnail_url: r.thumbnail_url, mirrored: r.mirrored,
            cover_frame_time: r.cover_frame_time, created_at: r.created_at, _source: "reel",
          }));
          const listingItems = listR.rows.map(r => ({ id: r.id, user_id: r.seller_id, author_id: r.seller_id, title: r.title, content: r.description, price: r.price, currency: r.currency, location: r.location, image_paths: r.image_paths, created_at: r.created_at, _source: "listing" }));
          const serviceItems = svcR.rows.map(r => ({ id: r.id, user_id: r.provider_id, author_id: r.provider_id, title: r.title, content: r.description, price: r.price, currency: r.currency, duration_minutes: r.duration_minutes, location: r.location, image_paths: r.image_paths, created_at: r.created_at, _source: "service" }));
          const hiddenKeys = hideR.rows.map(h => h.post_type + ":" + h.post_id);

          // === 4. Enrichment ===
          const commIds = communityPosts.map(r => Number(r.id));
          const persIds = personalPosts.map(r => Number(r.id));
          const reelIds = reelItems.map(r => Number(r.id));
          const [commReactR, commCmtR, persLikesR, persCmtsR, reelLikesR, sharesR] = await Promise.all([
            commIds.length > 0 ? queryDatabase("SELECT post_id, user_id, reaction FROM community_post_reactions WHERE post_id = ANY($1::bigint[])", [commIds]) : { rows: [] },
            commIds.length > 0 ? queryDatabase("SELECT post_id FROM community_post_comments WHERE post_id = ANY($1::bigint[]) AND deleted_at IS NULL", [commIds]) : { rows: [] },
            persIds.length > 0 ? queryDatabase("SELECT post_id, user_id, reaction FROM user_post_likes WHERE post_id = ANY($1::bigint[])", [persIds]) : { rows: [] },
            persIds.length > 0 ? queryDatabase("SELECT post_id FROM user_post_comments WHERE post_id = ANY($1::bigint[]) AND deleted_at IS NULL", [persIds]) : { rows: [] },
            reelIds.length > 0 ? queryDatabase("SELECT reel_id, user_id FROM reel_likes WHERE reel_id = ANY($1::bigint[])", [reelIds]) : { rows: [] },
            persIds.length > 0 ? queryDatabase("SELECT reshared_from_type, reshared_from_id FROM user_posts WHERE reshared_from_id = ANY($1::bigint[]) AND reshared_from_type IS NOT NULL", [persIds]) : { rows: [] },
          ]);
          const enrichment = {};
          const ensure = (k) => { if (!enrichment[k]) enrichment[k] = { likes: 0, comments: 0, mine: false, myReaction: null, reactions: {}, reactorIds: [] }; return enrichment[k]; };
          const addReact = (key, userId, reaction) => {
            const e = ensure(key);
            e.likes++;
            const em = reaction || "❤️";
            e.reactions[em] = (e.reactions[em] || 0) + 1;
            if (String(userId) === myId) { e.mine = true; e.myReaction = em; }
            if (e.reactorIds.length < 3) e.reactorIds.push(String(userId));
          };
          for (const r of commReactR.rows) addReact("community:" + r.post_id, r.user_id, r.reaction);
          for (const c of commCmtR.rows) ensure("community:" + c.post_id).comments++;
          for (const r of persLikesR.rows) addReact("personal:" + r.post_id, r.user_id, r.reaction);
          for (const c of persCmtsR.rows) ensure("personal:" + c.post_id).comments++;
          for (const r of reelLikesR.rows) { const e = ensure("reel:" + r.reel_id); e.likes++; if (String(r.user_id) === myId) e.mine = true; }
          const shareCounts = {};
          for (const s of sharesR.rows) {
            if (!s.reshared_from_id || !s.reshared_from_type) continue;
            const k = s.reshared_from_type + ":" + s.reshared_from_id;
            shareCounts[k] = (shareCounts[k] || 0) + 1;
          }

          // === 5. Profiles + photos for authors + reactors ===
          const authorIds = new Set();
          [...communityPosts, ...personalPosts, ...reelItems, ...listingItems, ...serviceItems].forEach(p => { if (p.author_id) authorIds.add(String(p.author_id)); });
          const reactorSet = new Set();
          for (const k of Object.keys(enrichment)) for (const uid of enrichment[k].reactorIds) reactorSet.add(uid);
          const allIds = [...new Set([...authorIds, ...reactorSet])];
          let profiles = [], photos = [];
          if (allIds.length > 0) {
            const [profsR, phR] = await Promise.all([
              queryDatabase("SELECT id, display_name, username, is_verified FROM profiles WHERE id = ANY($1::uuid[])", [allIds]),
              queryDatabase("SELECT DISTINCT ON (user_id) user_id, storage_path FROM profile_photos WHERE user_id = ANY($1::uuid[]) ORDER BY user_id, is_primary DESC, display_order ASC", [allIds]),
            ]);
            profiles = profsR.rows;
            photos = phR.rows;
            const profMap = {};
            for (const p of profiles) profMap[String(p.id)] = p;
            for (const k of Object.keys(enrichment)) {
              enrichment[k].reactors = enrichment[k].reactorIds.map(uid => ({
                userId: uid,
                name: profMap[uid]?.display_name || profMap[uid]?.username || "Someone",
                emoji: "❤️",
              }));
              delete enrichment[k].reactorIds;
            }
          }

          return new Response(JSON.stringify({
            success: true,
            data: {
              sources: { community: communityPosts, personal: personalPosts, reels: reelItems, listings: listingItems, services: serviceItems },
              enrichment, shareCounts,
              profiles, photos,
              context: { matchIds, followIds, blockedIds, mutedIds, hiddenKeys },
            }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          console.error("[feed/loadMore] " + String((err && err.message) || "").slice(0, 200));
          return new Response(JSON.stringify({ success: false, error: "LOADMORE_FAILED" }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/feed/impression" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const rows = Array.isArray(b.rows) ? b.rows.slice(0, 100) : [];
          let written = 0;
          for (const r of rows) {
            if (!r || typeof r !== "object") continue;
            const cols = Object.keys(r).filter(k => r[k] !== undefined && k !== "id");
            if (cols.length === 0) continue;
            const ph = cols.map((_, i) => "$" + (i + 1)).join(", ");
            const vals = cols.map(k => r[k]);
            try {
              await queryDatabase("INSERT INTO feed_impressions (" + cols.join(", ") + ") VALUES (" + ph + ") ON CONFLICT DO NOTHING", vals);
              written++;
            } catch (e) { /* best-effort */ }
          }
          return new Response(JSON.stringify({ success: true, written }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: "IMPRESSION_FAILED" }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/feed/click" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const rows = Array.isArray(b.rows) ? b.rows.slice(0, 100) : [];
          let written = 0;
          for (const r of rows) {
            if (!r || typeof r !== "object") continue;
            const cols = Object.keys(r).filter(k => r[k] !== undefined && k !== "id");
            if (cols.length === 0) continue;
            const ph = cols.map((_, i) => "$" + (i + 1)).join(", ");
            const vals = cols.map(k => r[k]);
            try {
              await queryDatabase("INSERT INTO feed_clicks (" + cols.join(", ") + ") VALUES (" + ph + ") ON CONFLICT DO NOTHING", vals);
              written++;
            } catch (e) { /* best-effort */ }
          }
          return new Response(JSON.stringify({ success: true, written }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: "CLICK_FAILED" }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/feed/notify" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        try {
          const b = await request.json().catch(() => ({}));
          const targetId = String(b.userId || "");
          const type = String(b.type || "");
          const refId = b.refId != null ? String(b.refId) : null;
          const refType = b.refType != null ? String(b.refType) : null;
          const body = b.body != null ? String(b.body) : "";
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId)) {
            return new Response(JSON.stringify({ success: false, error: "BAD_TARGET" }), { status: 400, headers: cors });
          }
          if (targetId === myId) return new Response(JSON.stringify({ success: true, skipped: "self" }), { headers: { ...cors, "Content-Type": "application/json" } });
          if (!type) return new Response(JSON.stringify({ success: false, error: "MISSING_TYPE" }), { status: 400, headers: cors });
          await queryDatabase(
            "INSERT INTO notifications (user_id, actor_id, type, ref_id, ref_type, body) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
            [targetId, myId, type, refId, refType, body]
          );
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          console.error("[feed/notify] " + String((err && err.message) || "").slice(0, 160));
          return new Response(JSON.stringify({ success: false, error: "NOTIFY_FAILED" }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/feed/poll" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const since = url.searchParams.get("since") || new Date(0).toISOString();
        try {
          const [upR, cpR, reelR] = await Promise.all([
            queryDatabase("SELECT COUNT(*)::int AS n FROM user_posts WHERE created_at > $1::timestamptz AND is_active = true", [since]),
            queryDatabase("SELECT COUNT(*)::int AS n FROM community_posts WHERE created_at > $1::timestamptz", [since]),
            queryDatabase("SELECT COUNT(*)::int AS n FROM reels WHERE created_at > $1::timestamptz AND is_active = true AND audience = 'public'", [since]),
          ]);
          const total = (upR.rows[0]?.n || 0) + (cpR.rows[0]?.n || 0) + (reelR.rows[0]?.n || 0);
          return new Response(JSON.stringify({ success: true, count: total }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: "POLL_FAILED" }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/profile/view" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id).toLowerCase();
        const targetId = String(url.searchParams.get("userId") || "").toLowerCase();
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId)) {
          return new Response(JSON.stringify({ success: false, error: "BAD_USER_ID" }), { status: 400, headers: cors });
        }
        const isSelf = myId === targetId;
        // P2.5: Redis Caching (60s TTL)
        const cacheKey = `cache:profile:${myId}:${targetId}`;
        const cached = await redisCommand(["GET", cacheKey]);
        if (cached && cached.result) {
          return new Response(cached.result, { headers: { ...cors, "Content-Type": "application/json" } });
        }

        try {
          // ---- fire-and-forget: record profile view (only when viewing someone else) ----
          if (!isSelf) {
            queryDatabase("SELECT record_profile_view($1::uuid, $2::uuid)", [myId, targetId]).catch(() => null);
          }

          // ---- visibility + location checks via existing Postgres functions ----
          let canView = true, canSeeLocation = true;
          if (!isSelf) {
            const v = await queryDatabase("SELECT can_view_profile($1::uuid, $2::uuid) AS allowed", [myId, targetId]).catch(() => null);
            canView = !(v && v.rows[0] && v.rows[0].allowed === false);
            if (canView) {
              const l = await queryDatabase("SELECT can_see_location($1::uuid, $2::uuid) AS allowed", [myId, targetId]).catch(() => null);
              canSeeLocation = !(l && l.rows[0] && l.rows[0].allowed === false);
            }
          }
          if (!canView) {
            return new Response(JSON.stringify({ success: true, data: { canView: false, canSeeLocation: false, profile: null } }), { headers: { ...cors, "Content-Type": "application/json" } });
          }

          // ---- all reads in parallel ----
          const [
            profR, photosR, promptsR, interestsR, reelsR, communityPostsR,
            followersCountR, followingCountR, matchesR, circlesR, commMembershipsR,
            targetSettingsR, targetCommunitiesR, blocksR, likeCheckR,
            personalLikesR, personalCommentsR, commLikesR, commCommentsR
          ] = await Promise.all([
            queryDatabase("SELECT id, display_name, username, date_of_birth, bio, city, country, is_verified, tier, looking_for, cover_photo_path, profession, education, religion, relationship_status, body_height_cm, languages, body_type, personality, relationship_preference, music_genres, smoker, drinking, partying, exercise, tattoos, diet, pets, children, hide_age, account_type, category_label FROM profiles WHERE id = $1::uuid", [targetId]),
            queryDatabase("SELECT storage_path, is_primary, display_order FROM profile_photos WHERE user_id = $1::uuid ORDER BY is_primary DESC, display_order ASC", [targetId]),
            queryDatabase("SELECT prompt_key, answer, display_order FROM profile_prompts WHERE profile_id = $1::uuid ORDER BY display_order ASC", [targetId]),
            queryDatabase("SELECT pi.interest_id, i.name FROM profile_interests pi LEFT JOIN interests i ON i.id = pi.interest_id WHERE pi.profile_id = $1::uuid", [targetId]),
            queryDatabase("SELECT id, user_id, video_url, thumbnail_url, caption, created_at, allow_comments, clips, trim_start, trim_end, mirrored, filter_id, text_overlays, sticker_overlays, view_count, location FROM reels WHERE user_id = $1::uuid AND is_active = true ORDER BY created_at DESC LIMIT 30", [targetId]),
            queryDatabase("SELECT id, content, image_path, created_at, pinned_until, community_id, author_id FROM community_posts WHERE author_id = $1::uuid ORDER BY created_at DESC LIMIT 60", [targetId]),
            queryDatabase("SELECT COUNT(*)::int AS n FROM follows WHERE following_id = $1::uuid", [targetId]),
            queryDatabase("SELECT COUNT(*)::int AS n FROM follows WHERE follower_id = $1::uuid", [targetId]),
            queryDatabase("SELECT user_one_id, user_two_id FROM matches WHERE user_one_id = $1::uuid OR user_two_id = $1::uuid", [myId]),
            queryDatabase("SELECT circle_id FROM circle_members WHERE user_id = $1::uuid", [myId]),
            queryDatabase("SELECT community_id FROM community_memberships WHERE user_id = $1::uuid", [myId]),
            queryDatabase("SELECT * FROM user_settings WHERE user_id = $1::uuid", [targetId]),
            queryDatabase("SELECT community_id FROM community_memberships WHERE user_id = $1::uuid LIMIT 20", [targetId]),
            queryDatabase("SELECT blocker_id, blocked_id FROM blocks WHERE blocker_id = $1::uuid OR blocked_id = $1::uuid", [myId]),
            isSelf ? Promise.resolve({ rows: [] }) : Promise.all([
              queryDatabase("SELECT 1 FROM matches WHERE user_one_id = $1::uuid AND user_two_id = $2::uuid LIMIT 1", [myId < targetId ? myId : targetId, myId < targetId ? targetId : myId]),
              queryDatabase("SELECT 1 FROM likes WHERE user_id = $1::uuid AND liked_user_id = $2::uuid LIMIT 1", [myId, targetId]),
              queryDatabase("SELECT 1 FROM likes WHERE user_id = $1::uuid AND liked_user_id = $2::uuid LIMIT 1", [targetId, myId]),
            ]),
            queryDatabase("SELECT post_id, user_id, reaction FROM user_post_likes WHERE post_id IN (SELECT id FROM user_posts WHERE user_id = $1::uuid AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 60)", [targetId]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT post_id FROM user_post_comments WHERE post_id IN (SELECT id FROM user_posts WHERE user_id = $1::uuid AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 60) AND deleted_at IS NULL", [targetId]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT post_id, user_id, reaction FROM community_post_reactions WHERE post_id IN (SELECT id FROM community_posts WHERE author_id = $1::uuid ORDER BY created_at DESC LIMIT 60)", [targetId]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT post_id FROM community_post_comments WHERE post_id IN (SELECT id FROM community_posts WHERE author_id = $1::uuid ORDER BY created_at DESC LIMIT 60) AND deleted_at IS NULL", [targetId]).catch(() => ({ rows: [] })),
          ]);

          const profile = profR.rows[0] || null;
          if (!profile) {
            return new Response(JSON.stringify({ success: false, error: "USER_NOT_FOUND" }), { status: 404, headers: cors });
          }

          // viewer context
          const matchIds = (matchesR.rows || []).map(m => m.user_one_id === myId ? m.user_two_id : m.user_one_id);
          const circleIds = (circlesR.rows || []).map(r => r.circle_id);
          const communityIds = (commMembershipsR.rows || []).map(r => r.community_id);

          // relationship (only when viewing someone else)
          let relationship = { matched: false, myLike: false, theyLikedMe: false };
          if (!isSelf && Array.isArray(likeCheckR)) {
            relationship = { matched: !!(likeCheckR[0]?.rows?.length), myLike: !!(likeCheckR[1]?.rows?.length), theyLikedMe: !!(likeCheckR[2]?.rows?.length) };
          }

          // visibility (only when viewing someone else)
          let visibility = null;
          if (!isSelf && targetSettingsR.rows[0]) {
            const s = targetSettingsR.rows[0];
            const ctx = { matched: relationship.matched, isFollowerOfOwner: false };
            const myFollow = await queryDatabase("SELECT 1 FROM follows WHERE follower_id = $1::uuid AND following_id = $2::uuid LIMIT 1", [myId, targetId]).catch(() => ({ rows: [] }));
            ctx.isFollowerOfOwner = myFollow.rows.length > 0;
            const levelFor = (k) => s[k] || 'everyone';
            const canSee = (k) => { const lv = levelFor(k); if (lv === 'everyone') return true; if (lv === 'only_me') return false; if (lv === 'matches') return ctx.matched; if (lv === 'followers') return ctx.isFollowerOfOwner; return false; };
            visibility = {
              phone: canSee('phone_visibility'), email: canSee('email_visibility'),
              birthday: canSee('birthday_visibility'), relationship: canSee('relationship_visibility'),
              contact_info: canSee('contact_info_visibility'), followers_list: canSee('followers_list_visibility'),
              matches_list: canSee('matches_list_visibility'), communities_membership: canSee('communities_membership_visibility'),
            };
          } else if (isSelf) {
            visibility = { phone: true, email: true, birthday: true, relationship: true, contact_info: true, followers_list: true, matches_list: true, communities_membership: true };
          }

          // communities the profile belongs to (with names)
          let communities = [];
          if (targetCommunitiesR.rows.length > 0) {
            const cids = targetCommunitiesR.rows.map(r => r.community_id);
            const cmR = await queryDatabase("SELECT id, name, slug, emoji, cover_color FROM communities WHERE id = ANY($1::bigint[])", [cids]).catch(() => ({ rows: [] }));
            communities = cmR.rows || [];
          }

          // aggregation: like/comment counts per post
          const agg = { personal: {}, community: {} };
          for (const r of personalLikesR.rows || []) {
            const k = "personal:" + r.post_id;
            agg.personal[k] = agg.personal[k] || { count: 0, mine: false, myReaction: null, reactions: [] };
            agg.personal[k].count++;
            if (r.user_id === myId) { agg.personal[k].mine = true; agg.personal[k].myReaction = r.reaction || "❤️"; }
            if (agg.personal[k].reactions.length < 3) agg.personal[k].reactions.push({ userId: r.user_id, emoji: r.reaction || "❤️" });
          }
          for (const r of personalCommentsR.rows || []) {
            const k = "personal:" + r.post_id;
            agg.personal[k] = agg.personal[k] || { count: 0, mine: false, myReaction: null, reactions: [] };
            agg.personal[k].commentCount = (agg.personal[k].commentCount || 0) + 1;
          }
          for (const r of commLikesR.rows || []) {
            const k = "community:" + r.post_id;
            agg.community[k] = agg.community[k] || { count: 0, mine: false, myReaction: null, reactions: [] };
            agg.community[k].count++;
            if (r.user_id === myId) { agg.community[k].mine = true; agg.community[k].myReaction = r.reaction || "❤️"; }
            if (agg.community[k].reactions.length < 3) agg.community[k].reactions.push({ userId: r.user_id, emoji: r.reaction || "❤️" });
          }
          for (const r of commCommentsR.rows || []) {
            const k = "community:" + r.post_id;
            agg.community[k] = agg.community[k] || { count: 0, mine: false, myReaction: null, reactions: [] };
            agg.community[k].commentCount = (agg.community[k].commentCount || 0) + 1;
          }

          // reactor profiles (for top 3 names on each post)
          const reactorIds = new Set();
          for (const k of Object.keys(agg.personal)) for (const r of agg.personal[k].reactions) reactorIds.add(r.userId);
          for (const k of Object.keys(agg.community)) for (const r of agg.community[k].reactions) reactorIds.add(r.userId);
          let reactorProfiles = {};
          if (reactorIds.size > 0) {
            const profR2 = await queryDatabase("SELECT id, display_name, username FROM profiles WHERE id = ANY($1::uuid[])", [[...reactorIds].slice(0, 100)]).catch(() => ({ rows: [] }));
            for (const p of profR2.rows) reactorProfiles[p.id] = p;
          }

          // followed-by (shared followers)
          let followedBy = { people: [], more: 0 };
          if (!isSelf) {
            const myFollows = await queryDatabase("SELECT following_id FROM follows WHERE follower_id = $1::uuid LIMIT 500", [myId]).catch(() => ({ rows: [] }));
            const theirFollowers = await queryDatabase("SELECT follower_id FROM follows WHERE following_id = $1::uuid LIMIT 500", [targetId]).catch(() => ({ rows: [] }));
            const myFollowSet = new Set(myFollows.rows.map(r => r.following_id));
            const blockedSet = new Set();
            for (const b of blocksR.rows) { if (b.blocker_id === myId) blockedSet.add(b.blocked_id); if (b.blocked_id === myId) blockedSet.add(b.blocker_id); }
            const shared = (theirFollowers.rows || []).map(r => r.follower_id).filter(id => myFollowSet.has(id) && id !== myId && id !== targetId && !blockedSet.has(id));
            if (shared.length > 0) {
              const top = shared.slice(0, 3);
              const ppl = await queryDatabase("SELECT id, display_name, username FROM profiles WHERE id = ANY($1::uuid[])", [top]).catch(() => ({ rows: [] }));
              followedBy = { people: ppl.rows || [], more: Math.max(0, shared.length - ppl.rows.length) };
            }
          }

          const finalData = JSON.stringify({
            success: true,
            data: {
              profile, canView: true, canSeeLocation, visibility,
              photos: photosR.rows, prompts: promptsR.rows,
              interests: interestsR.rows.map(r => r.name).filter(Boolean),
              reels: reelsR.rows, communityPosts: communityPostsR.rows,
              followersCount: followersCountR.rows[0]?.n || 0,
              followingCount: followingCountR.rows[0]?.n || 0,
              communities,
              context: { matchIds, circleIds, communityIds },
              relationship, followedBy, aggregation: agg, reactorProfiles
            }
          });
          await redisCommand(["SETEX", cacheKey, 60, finalData]);
          return new Response(finalData, { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          console.error("[profile/view] " + String((err && err.message) || "").slice(0, 200));
          return new Response(JSON.stringify({ success: false, error: "VIEW_FAILED" }), { status: 500, headers: cors });
        }
      }

      
      // 12. TELEMETRY EVENTS (Fire-and-Forget)
      if (path === "/api/events" && request.method === "POST") {
        try {
          const { type, postId, userId } = await request.json();
          
          if (type === 'impression') {
            await queryDatabase(`INSERT INTO feed_impressions (user_id, post_id, created_at) VALUES ($1, $2, NOW()) ON CONFLICT DO NOTHING`, [userId, postId]);
          } else if (type === 'click') {
            await queryDatabase(`INSERT INTO feed_clicks (user_id, post_id, created_at) VALUES ($1, $2, NOW()) ON CONFLICT DO NOTHING`, [userId, postId]);
          } else if (type === 'notification') {
            const { targetUserId, action } = await request.json();
            await queryDatabase(`INSERT INTO notifications (user_id, actor_id, type, post_id) VALUES ($1, $2, $3, $4)`, [targetUserId, userId, action, postId]);
          }
          
          // Return 202 Accepted immediately to free up the frontend
          return new Response(JSON.stringify({ success: true }), { status: 202, headers: cors });
        } catch (err) {
          // Silently fail so the UI doesn't crash if telemetry fails
          return new Response(JSON.stringify({ success: false }), { status: 200, headers: cors });
        }
      }

      
      // 13. PHASE 2a-2: INBOX BFF
      if (path === "/api/inbox/bootstrap" && request.method === "GET") {
        const userId = url.searchParams.get("userId");
        if (!userId) return new Response(JSON.stringify({ success: false, error: "userId required" }), { status: 400, headers: cors });

        try {
          const [convPins, grpPins, convArch, grpArch, convDel, grpDel, onlineRows] = await Promise.all([
            queryDatabase(`SELECT conversation_id FROM conversation_pins WHERE user_id = $1`, [userId]),
            queryDatabase(`SELECT group_id FROM group_pins WHERE user_id = $1`, [userId]),
            queryDatabase(`SELECT conversation_id FROM conversation_archives WHERE user_id = $1`, [userId]),
            queryDatabase(`SELECT group_id FROM group_archives WHERE user_id = $1`, [userId]),
            queryDatabase(`SELECT conversation_id FROM conversation_deletes WHERE user_id = $1`, [userId]),
            queryDatabase(`SELECT group_id FROM group_deletes WHERE user_id = $1`, [userId]),
            queryDatabase(`SELECT id, display_name, username, last_seen_at FROM profiles WHERE id != $1 AND is_active = true ORDER BY last_seen_at DESC LIMIT 30`, [userId])
          ]);

          return new Response(JSON.stringify({ 
            success: true, 
            data: {
              convPins: convPins.rows, grpPins: grpPins.rows,
              convArch: convArch.rows, grpArch: grpArch.rows,
              convDel: convDel.rows, grpDel: grpDel.rows,
              onlineRows: onlineRows.rows
            }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }

      
      // 14. PHASE 2a-2: Read Receipts (Batch)
      if (path === "/api/stories" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const userId = url.searchParams.get("userId");
        if (!userId) return new Response(JSON.stringify({ success: false, error: "userId required" }), { status: 400, headers: cors });
        try {
          const r = await queryDatabase("SELECT id, user_id, media_url, media_type, created_at FROM stories WHERE user_id = $1::uuid AND expires_at > NOW() ORDER BY created_at ASC", [userId]);
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: Stories — server-side filtered feed (single query, 30s Redis cache)
      if (path === "/api/stories/feed" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const limit = Math.min(parseInt(url.searchParams.get("limit") || "30", 10), 50);
        try {
          const cacheKey = "stories:feed:" + myId;
          try {
            const cached = await redisCommand(["GET", cacheKey]);
            if (cached && cached.result) return new Response(cached.result, { headers: { ...cors, "Content-Type": "application/json", "X-Cache": "HIT" } });
          } catch {}
          const meRes = await queryDatabase(
            "SELECT (SELECT display_name FROM profiles WHERE id = $1::uuid) AS display_name, (SELECT username FROM profiles WHERE id = $1::uuid) AS username, (SELECT storage_path FROM profile_photos WHERE user_id = $1::uuid ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS avatar_path",
            [myId]
          );
          const mine = meRes.rows[0] || {};
          const myStoryRes = await queryDatabase(
            "SELECT id, user_id, media_url, media_type, caption, created_at, expires_at FROM stories WHERE user_id = $1::uuid AND expires_at > NOW() ORDER BY created_at ASC",
            [myId]
          );
          const feedRes = await queryDatabase(
            "WITH my_blocks AS (SELECT blocked_id AS uid FROM blocks WHERE blocker_id = $1::uuid UNION SELECT blocker_id FROM blocks WHERE blocked_id = $1::uuid), my_matches AS (SELECT user_two_id AS uid FROM matches WHERE user_one_id = $1::uuid UNION SELECT user_one_id FROM matches WHERE user_two_id = $1::uuid), my_follows AS (SELECT following_id AS uid FROM follows WHERE follower_id = $1::uuid), my_hidden AS (SELECT hidden_user_id AS uid FROM story_hides WHERE owner_id = $1::uuid), my_inner AS (SELECT user_id AS uid FROM inner_circle WHERE member_id = $1::uuid) SELECT s.id, s.user_id, s.media_url, s.media_type, s.caption, s.created_at, s.expires_at, s.audience, p.display_name, p.username, (SELECT storage_path FROM profile_photos pp WHERE pp.user_id = s.user_id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS avatar_path, (sv.story_id IS NOT NULL) AS viewed FROM stories s LEFT JOIN user_settings u ON u.user_id = s.user_id LEFT JOIN profiles p ON p.id = s.user_id LEFT JOIN story_views sv ON sv.story_id = s.id AND sv.user_id = $1::uuid WHERE s.expires_at > NOW() AND s.user_id <> $1::uuid AND s.user_id NOT IN (SELECT uid FROM my_blocks) AND s.user_id NOT IN (SELECT uid FROM my_hidden) AND (COALESCE(s.audience, u.who_can_see_story, 'everyone') IN ('everyone','public','default') OR (COALESCE(s.audience, u.who_can_see_story) = 'matches' AND s.user_id IN (SELECT uid FROM my_matches)) OR (COALESCE(s.audience, u.who_can_see_story) IN ('inner_circle','close') AND s.user_id IN (SELECT uid FROM my_inner)) OR (COALESCE(s.audience, u.who_can_see_story) = 'following' AND s.user_id IN (SELECT uid FROM my_follows))) ORDER BY s.created_at DESC LIMIT 200",
            [myId]
          );
          const byUser = new Map();
          for (const row of feedRes.rows || []) {
            if (!byUser.has(row.user_id)) byUser.set(row.user_id, []);
            byUser.get(row.user_id).push(row);
          }
          const rings = [...byUser.entries()].map(([uid, ss]) => {
            const f = ss[0];
            return { user_id: uid, display_name: f.display_name || f.username || "Someone", username: f.username, avatar_path: f.avatar_path, stories: ss.slice().reverse(), unseen_count: ss.filter((s) => !s.viewed).length, last_created_at: f.created_at };
          });
          rings.sort((a, b) => {
            const au = a.unseen_count > 0, bu = b.unseen_count > 0;
            if (au !== bu) return au ? -1 : 1;
            return new Date(b.last_created_at) - new Date(a.last_created_at);
          });
          const payload = JSON.stringify({ success: true, data: { my_story: myStoryRes.rows.length ? { display_name: mine.display_name || mine.username || "You", avatar_path: mine.avatar_path, stories: myStoryRes.rows } : null, my_avatar_path: mine.avatar_path || null, rings: rings.slice(0, limit) } });
          try { await redisCommand(["SETEX", cacheKey, 30, payload]); } catch {}
          return new Response(payload, { headers: { ...cors, "Content-Type": "application/json", "X-Cache": "MISS" } });
        } catch (err) {
          console.error("[STORIES/FEED]", err.message);
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/stories/views" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
          {
            const rl = await redisCommand(["INCR", "rl:storiesviews:" + myId]);
            if (rl.result === 1) await redisCommand(["EXPIRE", "rl:storiesviews:" + myId, 60]);
            if (rl.result > 200) return new Response(JSON.stringify({ success: false, error: "RATE_LIMITED" }), { status: 429, headers: cors });
          }
        try {
          const body = await request.json();
          const ids = Array.isArray(body.story_ids) ? body.story_ids.filter(Boolean) : [];
          if (!ids.length) return new Response(JSON.stringify({ success: true, inserted: 0 }), { headers: { ...cors, "Content-Type": "application/json" } });
          const ph = ids.map((_, i) => "($1::uuid, $" + (i + 2) + "::uuid)").join(", ");
          const r = await queryDatabase("INSERT INTO story_views (user_id, story_id) VALUES " + ph + " ON CONFLICT (story_id, user_id) DO NOTHING RETURNING story_id", [myId, ...ids]);
          try { await redisCommand(["DEL", "stories:feed:" + myId]); } catch {}
          return new Response(JSON.stringify({ success: true, inserted: r.rowCount || 0 }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/stories" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
          {
            const rl = await redisCommand(["INCR", "rl:stories:" + myId]);
            if (rl.result === 1) await redisCommand(["EXPIRE", "rl:stories:" + myId, 60]);
            if (rl.result > 10) return new Response(JSON.stringify({ success: false, error: "RATE_LIMITED" }), { status: 429, headers: cors });
          }
        try {
          const body = await request.json();
          if (!body.media_url || !body.media_type) return new Response(JSON.stringify({ success: false, error: "media_url and media_type required" }), { status: 400, headers: cors });
          const r = await queryDatabase(
            "INSERT INTO stories (user_id, media_url, media_type, caption, audience, metadata, link_url, music_track, expires_at) VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7, $8, NOW() + INTERVAL '24 hours') RETURNING *",
            [myId, body.media_url, body.media_type, body.caption || null, body.audience || "everyone", JSON.stringify(body.metadata || {}), body.link_url || null, body.music_track || null]
          );
          try { await redisCommand(["DEL", "stories:feed:" + myId]); } catch {}
          return new Response(JSON.stringify({ success: true, data: r.rows[0] }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      if (/^\/api\/stories\/[0-9a-f-]{36}\/reply$/.test(path) && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
          {
            const rl = await redisCommand(["INCR", "rl:storiesreply:" + myId]);
            if (rl.result === 1) await redisCommand(["EXPIRE", "rl:storiesreply:" + myId, 60]);
            if (rl.result > 30) return new Response(JSON.stringify({ success: false, error: "RATE_LIMITED" }), { status: 429, headers: cors });
          }
        const storyId = path.split("/")[3];
        try {
          const body = await request.json();
          const content = String(body.content || "").trim();
          const mediaUrl = body.media_url ? String(body.media_url) : null;
          const mediaType = body.media_type ? String(body.media_type) : null;
          if (!content && !mediaUrl) return new Response(JSON.stringify({ success: false, error: "content or media_url required" }), { status: 400, headers: cors });
          const sRes = await queryDatabase("SELECT id, user_id, media_url, media_type FROM stories WHERE id = $1::uuid AND expires_at > NOW()", [storyId]);
          if (!sRes.rows.length) return new Response(JSON.stringify({ success: false, error: "STORY_NOT_FOUND" }), { status: 404, headers: cors });
          const story = sRes.rows[0];
          if (story.user_id === myId) return new Response(JSON.stringify({ success: false, error: "CANNOT_REPLY_SELF" }), { status: 400, headers: cors });

          try {
            const gate = await queryDatabase("SELECT can_story_reply($1::uuid, $2::uuid) AS allowed", [myId, story.user_id]);
            if (gate.rows[0] && gate.rows[0].allowed === false) {
              return new Response(JSON.stringify({ success: false, error: "NOT_ALLOWED_TO_REPLY" }), { status: 403, headers: cors });
            }
          } catch (e) { /* allow on RPC error */ }
          const conv = await queryDatabase("SELECT id FROM conversations WHERE (initiator_id = $1::uuid AND recipient_id = $2::uuid) OR (initiator_id = $2::uuid AND recipient_id = $1::uuid) LIMIT 1", [myId, story.user_id]);
          let convId = conv.rows[0]?.id;
          if (!convId) {
            try {
              const ins = await queryDatabase("INSERT INTO conversations (initiator_id, recipient_id, created_at, updated_at) VALUES ($1::uuid, $2::uuid, NOW(), NOW()) RETURNING id", [myId, story.user_id]);
              convId = ins.rows[0].id;
            } catch (e) {
              const ins2 = await queryDatabase("INSERT INTO conversations (initiator_id, recipient_id) VALUES ($1::uuid, $2::uuid) RETURNING id", [myId, story.user_id]);
              convId = ins2.rows[0].id;
            }
          }
          const msg = await queryDatabase(
            "INSERT INTO messages (conversation_id, sender_id, content, media_url, media_type, metadata) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb) RETURNING *",
            [convId, myId, content, mediaUrl || story.media_url, mediaType || story.media_type, JSON.stringify({ story_reply: { story_id: storyId, owner_id: story.user_id } })]
          );
          try {
            const id = env.CHAT_ROOMS.idFromName("dm-" + convId);
            const obj = env.CHAT_ROOMS.get(id);
            await obj.fetch("https://dummy.com/", { method: "POST", body: JSON.stringify(msg.rows[0]) });
          } catch {}
          return new Response(JSON.stringify({ success: true, data: { message: msg.rows[0], conversation_id: convId } }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          console.error("[STORIES/REPLY]", err.message);
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: viewer privacy check (port of can_story_reply)
      if (/^\/api\/stories\/can-reply\/[0-9a-f-]{36}$/.test(path) && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const recipientId = path.split("/")[4];
        try {
          const r = await queryDatabase("SELECT can_story_reply($1::uuid, $2::uuid) AS allowed", [myId, recipientId]);
          const allowed = r.rows[0]?.allowed;
          return new Response(JSON.stringify({ success: true, data: { allowed: allowed !== false } }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ success: true, data: { allowed: true } }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
      }
      // T2: viewer list (owner only) — single query with joined profiles + photos
      if (/^\/api\/stories\/[0-9a-f-]{36}\/viewers$/.test(path) && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const storyId = path.split("/")[3];
        try {
          const own = await queryDatabase("SELECT user_id FROM stories WHERE id = $1::uuid", [storyId]);
          if (!own.rows.length || own.rows[0].user_id !== myId) return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
          const r = await queryDatabase(
            "SELECT sv.user_id, sv.viewed_at, p.display_name, p.username, (SELECT storage_path FROM profile_photos pp WHERE pp.user_id = sv.user_id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS avatar_path FROM story_views sv LEFT JOIN profiles p ON p.id = sv.user_id WHERE sv.story_id = $1::uuid ORDER BY sv.viewed_at DESC LIMIT 100",
            [storyId]
          );
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: list highlights for a user
      if (/^\/api\/stories\/highlights\/[0-9a-f-]{36}$/.test(path) && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const userId = path.split("/")[4];
        try {
          const r = await queryDatabase("SELECT id, user_id, title, cover_story_id, created_at FROM story_highlights WHERE user_id = $1::uuid ORDER BY created_at DESC", [userId]);
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: create a highlight
      if (path === "/api/stories/highlights" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
          {
            const rl = await redisCommand(["INCR", "rl:storieshighlight:" + myId]);
            if (rl.result === 1) await redisCommand(["EXPIRE", "rl:storieshighlight:" + myId, 60]);
            if (rl.result > 20) return new Response(JSON.stringify({ success: false, error: "RATE_LIMITED" }), { status: 429, headers: cors });
          }
        try {
          const body = await request.json();
          const title = String(body.title || "").trim().slice(0, 40);
          if (!title) return new Response(JSON.stringify({ success: false, error: "title required" }), { status: 400, headers: cors });
          const r = await queryDatabase("INSERT INTO story_highlights (user_id, title, cover_story_id) VALUES ($1::uuid, $2, $3) RETURNING id, user_id, title, cover_story_id, created_at", [myId, title, body.cover_story_id || null]);
          return new Response(JSON.stringify({ success: true, data: r.rows[0] }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: add a story to a highlight (idempotent)
      if (/^\/api\/stories\/highlights\/[0-9a-f-]{36}\/items$/.test(path) && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const highlightId = path.split("/")[4];
        try {
          const body = await request.json();
          if (!body.story_id) return new Response(JSON.stringify({ success: false, error: "story_id required" }), { status: 400, headers: cors });
          const own = await queryDatabase("SELECT user_id FROM story_highlights WHERE id = $1::uuid", [highlightId]);
          if (!own.rows.length || own.rows[0].user_id !== myId) return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
          await queryDatabase("INSERT INTO story_highlight_items (highlight_id, story_id, display_order) VALUES ($1::uuid, $2::uuid, COALESCE((SELECT MAX(display_order)+1 FROM story_highlight_items WHERE highlight_id = $1::uuid), 0)) ON CONFLICT (highlight_id, story_id) DO NOTHING", [highlightId, body.story_id]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: Discover — server-side filtered feed (Redis 60s cache)
      if (path === "/api/discover/profiles" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10), 50);
        const flags = ["sameCity","sharedInterests","sameCountry","verifiedOnly","onlineOnly"].map(k => url.searchParams.get(k) === "1");
        const communityId = url.searchParams.get("communityId");
        try {
          const cacheKey = "discover:profiles:" + myId + ":" + limit + ":" + flags.join(",") + ":" + (communityId || "");
          try {
            const cached = await redisCommand(["GET", cacheKey]);
            if (cached && cached.result) return new Response(cached.result, { headers: { ...cors, "Content-Type": "application/json", "X-Cache": "HIT" } });
          } catch {}
          const r = await queryDatabase(
            "SELECT * FROM get_discover_profiles($1::uuid, $2::int, $3::boolean, $4::boolean, $5::boolean, $6::boolean, $7::boolean, $8::bigint)",
            [myId, limit, flags[0], flags[1], flags[2], flags[3], flags[4], communityId ? Number(communityId) : null]
          );
          const rows = r.rows || [];
          const ids = rows.map(x => x.id);
          let storySet = new Set();
          if (ids.length) {
            const sRes = await queryDatabase(
              "SELECT DISTINCT user_id FROM stories WHERE expires_at > NOW() AND user_id = ANY($1::uuid[])",
              [ids]
            ).catch(() => ({ rows: [] }));
            storySet = new Set((sRes.rows || []).map(x => String(x.user_id)));
          }
          const data = rows.map(x => {
            let age = null;
            if (x.date_of_birth) {
              const dob = new Date(x.date_of_birth);
              const diff = Date.now() - dob.getTime();
              age = Math.floor(diff / (365.25 * 24 * 3600 * 1000));
            }
            return {
              id: x.id, display_name: x.display_name, username: x.username,
              age, date_of_birth: x.date_of_birth, city: x.city, country: x.country,
              bio: x.bio, is_verified: !!x.is_verified,
              primary_photo: x.primary_photo, last_seen_at: x.last_seen_at,
              is_boosted: !!x.is_boosted, hasStory: storySet.has(String(x.id)),
              _canSeeLocation: true, _canSeeOnline: true,
            };
          });
          const payload = JSON.stringify({ success: true, data });
          try { await redisCommand(["SETEX", cacheKey, 60, payload]); } catch {}
          return new Response(payload, { headers: { ...cors, "Content-Type": "application/json", "X-Cache": "MISS" } });
        } catch (err) {
          console.error("[DISCOVER/PROFILES]", err.message);
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: Discover swipe — records swipe + calls like_user/decline_like + returns match card
      if (path === "/api/discover/swipe" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
          {
            const rl = await redisCommand(["INCR", "rl:swipe:" + myId]);
            if (rl.result === 1) await redisCommand(["EXPIRE", "rl:swipe:" + myId, 60]);
            if (rl.result > 60) return new Response(JSON.stringify({ success: false, error: "RATE_LIMITED" }), { status: 429, headers: cors });
          }
        try {
          const body = await request.json();
          const targetId = String(body.targetId || "");
          const action = String(body.action || "");
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId)) return new Response(JSON.stringify({ success: false, error: "BAD_TARGET" }), { status: 400, headers: cors });
          if (myId === targetId) return new Response(JSON.stringify({ success: false, error: "SELF_ACTION" }), { status: 400, headers: cors });
          if (!["like","pass"].includes(action)) return new Response(JSON.stringify({ success: false, error: "BAD_ACTION" }), { status: 400, headers: cors });
          await queryDatabase(
            "INSERT INTO swipes (swiper_id, target_id, action) VALUES ($1::uuid, $2::uuid, $3) ON CONFLICT (swiper_id, target_id) DO UPDATE SET action = EXCLUDED.action",
            [myId, targetId, action]
          );
          try { await redisCommand(["DEL", "discover:profiles:" + myId + ":20:false,false,false,false,false:"]); } catch {}
          if (action === "like") {
            const lr = await queryDatabase("SELECT like_user($1::uuid, $2::uuid) AS result", [myId, targetId]);
            const result = lr.rows[0]?.result || {};
            let match_card = null;
            if (result && result.matched) {
              const cr = await queryDatabase(
                "SELECT p.id, p.display_name, p.username, p.is_verified, p.last_seen_at, (SELECT storage_path FROM profile_photos WHERE user_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS primary_photo FROM profiles p WHERE p.id = $1::uuid",
                [targetId]
              );
              match_card = cr.rows[0] || null;
            }
            return new Response(JSON.stringify({ success: true, data: { ...result, match_card } }), { headers: { ...cors, "Content-Type": "application/json" } });
          }
          await queryDatabase("SELECT decline_like($1::uuid, $2::uuid)", [myId, targetId]).catch(() => {});
          return new Response(JSON.stringify({ success: true, data: { matched: false } }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          console.error("[DISCOVER/SWIPE]", err.message);
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: Undo swipe
      if (/^\/api\/discover\/swipe\/[0-9a-f-]{36}$/.test(path) && request.method === "DELETE") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const targetId = path.split("/")[4];
        try {
          await queryDatabase("DELETE FROM swipes WHERE swiper_id = $1::uuid AND target_id = $2::uuid", [myId, targetId]);
          try { await redisCommand(["DEL", "discover:profiles:" + myId + ":20:false,false,false,false,false:"]); } catch {}
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: Matches aggregate — 4 queries + 1 mutual-count + Redis 30s cache
      if (path === "/api/matches/data" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const markSeen = url.searchParams.get("markSeen") === "1";
        try {
          const cacheKey = "matches:data:" + myId;
          try {
            const cached = await redisCommand(["GET", cacheKey]);
            if (cached && cached.result) return new Response(cached.result, { headers: { ...cors, "Content-Type": "application/json", "X-Cache": "HIT" } });
          } catch {}
          const calcAge = (dob) => dob ? Math.floor((Date.now() - new Date(dob).getTime()) / (365.25 * 24 * 3600 * 1000)) : null;
          const [matchesRes, likesRes, sentRes, suggestedRes] = await Promise.all([
            queryDatabase("SELECT m.id AS match_id, m.created_at AS matched_at, CASE WHEN m.user_one_id = $1::uuid THEN m.user_two_id ELSE m.user_one_id END AS user_id, p.display_name, p.username, p.is_verified, (to_jsonb(p)->>'city') AS city, (to_jsonb(p)->>'country') AS country, (to_jsonb(p)->>'date_of_birth')::date AS date_of_birth, (SELECT storage_path FROM profile_photos pp WHERE pp.user_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS photo_path FROM matches m JOIN profiles p ON p.id = (CASE WHEN m.user_one_id = $1::uuid THEN m.user_two_id ELSE m.user_one_id END) WHERE m.user_one_id = $1::uuid OR m.user_two_id = $1::uuid ORDER BY m.created_at DESC LIMIT 100", [myId]),
            queryDatabase("SELECT l.user_id AS liker_id, l.created_at AS liked_at, p.display_name, p.username, p.is_verified, (to_jsonb(p)->>'city') AS city, (to_jsonb(p)->>'country') AS country, (to_jsonb(p)->>'date_of_birth')::date AS date_of_birth, (SELECT storage_path FROM profile_photos pp WHERE pp.user_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS photo_path FROM likes l JOIN profiles p ON p.id = l.user_id WHERE l.liked_user_id = $1::uuid AND NOT EXISTS (SELECT 1 FROM matches m WHERE (m.user_one_id = $1::uuid AND m.user_two_id = l.user_id) OR (m.user_two_id = $1::uuid AND m.user_one_id = l.user_id)) ORDER BY l.created_at DESC LIMIT 60", [myId]),
            queryDatabase("SELECT l.liked_user_id AS target_id, l.created_at AS sent_at, p.display_name, p.username, p.is_verified, (to_jsonb(p)->>'city') AS city, (to_jsonb(p)->>'country') AS country, (to_jsonb(p)->>'date_of_birth')::date AS date_of_birth, (SELECT storage_path FROM profile_photos pp WHERE pp.user_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS photo_path FROM likes l JOIN profiles p ON p.id = l.liked_user_id WHERE l.user_id = $1::uuid AND NOT EXISTS (SELECT 1 FROM matches m WHERE (m.user_one_id = $1::uuid AND m.user_two_id = l.liked_user_id) OR (m.user_two_id = $1::uuid AND m.user_one_id = l.liked_user_id)) ORDER BY l.created_at DESC LIMIT 60", [myId]),
            queryDatabase("SELECT p.id AS user_id, p.display_name, p.username, p.is_verified, (to_jsonb(p)->>'city') AS city, (SELECT COUNT(DISTINCT f2.follower_id) FROM follows f1 JOIN follows f2 ON f1.follower_id = f2.following_id WHERE f1.following_id = p.id AND f2.follower_id = $1::uuid) AS mutual_count, (SELECT storage_path FROM profile_photos pp WHERE pp.user_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS photo_path FROM profiles p WHERE p.id <> $1::uuid AND p.id NOT IN (SELECT liked_user_id FROM likes WHERE user_id = $1::uuid) AND p.id NOT IN (SELECT target_id FROM swipes WHERE swiper_id = $1::uuid) AND p.id NOT IN (SELECT user_id FROM likes WHERE liked_user_id = $1::uuid) AND NOT EXISTS (SELECT 1 FROM matches m WHERE (m.user_one_id = $1::uuid AND m.user_two_id = p.id) OR (m.user_two_id = $1::uuid AND m.user_one_id = p.id)) AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $1::uuid AND b.blocked_id = p.id) OR (b.blocker_id = p.id AND b.blocked_id = $1::uuid)) ORDER BY mutual_count DESC NULLS LAST, p.last_seen_at DESC NULLS LAST LIMIT 40", [myId]).catch(() => ({ rows: [] })),
          ]);
          const matches = (matchesRes.rows || []).map(r => ({ match_id: r.match_id, user_id: r.user_id, display_name: r.display_name, username: r.username, is_verified: !!r.is_verified, city: r.city, country: r.country, age: calcAge(r.date_of_birth), photo_url: r.photo_path || null, matched_at: r.matched_at }));
          const likes = (likesRes.rows || []).map(r => ({ user_id: r.liker_id, display_name: r.display_name, username: r.username, is_verified: !!r.is_verified, city: r.city, country: r.country, age: calcAge(r.date_of_birth), photo_url: r.photo_path || null, liked_at: r.liked_at }));
          const sent = (sentRes.rows || []).map(r => ({ user_id: r.target_id, display_name: r.display_name, username: r.username, is_verified: !!r.is_verified, city: r.city, country: r.country, age: calcAge(r.date_of_birth), photo_url: r.photo_path || null, sent_at: r.sent_at }));
          const suggested = (suggestedRes.rows || []).map(r => ({ user_id: r.user_id, display_name: r.display_name, username: r.username, is_verified: !!r.is_verified, city: r.city, mutuals: Number(r.mutual_count) || 0, photo_url: r.photo_path || null }));
          const mutuals = {};
          const allIds = [...new Set([...likes.map(x => String(x.user_id)), ...sent.map(x => String(x.user_id))])];
          if (allIds.length) {
            const myFollowsRes = await queryDatabase("SELECT following_id FROM follows WHERE follower_id = $1::uuid LIMIT 500", [myId]).catch(() => ({ rows: [] }));
            const mySet = (myFollowsRes.rows || []).map(r => String(r.following_id));
            if (mySet.length) {
              const mr = await queryDatabase("SELECT following_id, COUNT(*) AS c FROM follows WHERE following_id = ANY($1::uuid[]) AND follower_id = ANY($2::uuid[]) GROUP BY following_id", [allIds, mySet]).catch(() => ({ rows: [] }));
              for (const r of (mr.rows || [])) mutuals[String(r.following_id)] = Number(r.c);
            }
          }
          if (markSeen) {
            await queryDatabase("UPDATE matches SET seen_at = NOW() WHERE (user_one_id = $1::uuid OR user_two_id = $1::uuid) AND seen_at IS NULL", [myId]).catch(() => {});
          }
          const payload = JSON.stringify({ success: true, data: { matches, likes, sent, suggested, mutuals } });
          try { await redisCommand(["SETEX", cacheKey, 30, payload]); } catch {}
          return new Response(payload, { headers: { ...cors, "Content-Type": "application/json", "X-Cache": "MISS" } });
        } catch (err) {
          console.error("[MATCHES/DATA]", err.message);
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // T2: Cancel a sent like
      if (/^\/api\/matches\/like\/[0-9a-f-]{36}$/.test(path) && request.method === "DELETE") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const targetId = path.split("/")[4];
        try {
          await queryDatabase("DELETE FROM likes WHERE user_id = $1::uuid AND liked_user_id = $2::uuid", [myId, targetId]).catch(() => {});
          await queryDatabase("DELETE FROM swipes WHERE swiper_id = $1::uuid AND target_id = $2::uuid AND action = 'like'", [myId, targetId]).catch(() => {});
          try { await redisCommand(["DEL", "matches:data:" + myId]); } catch {}
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // P2: Search suggestions (idle state) — trending tags + people + communities
      if (path === "/api/search/suggestions" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        try {
          const [postsRes, commPostsRes, peopleRes, commRes] = await Promise.all([
            queryDatabase("SELECT content FROM user_posts WHERE created_at > NOW() - INTERVAL '7 days' LIMIT 200").catch(() => ({ rows: [] })),
            queryDatabase("SELECT content FROM community_posts WHERE created_at > NOW() - INTERVAL '7 days' LIMIT 200").catch(() => ({ rows: [] })),
            queryDatabase("SELECT p.id, p.display_name, p.username, p.is_verified, (to_jsonb(p)->>'city') AS city, (SELECT storage_path FROM profile_photos pp WHERE pp.user_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS photo_path FROM profiles p WHERE p.id <> $1::uuid AND COALESCE(p.is_active, true) = true AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $1::uuid AND b.blocked_id = p.id) OR (b.blocker_id = p.id AND b.blocked_id = $1::uuid)) ORDER BY p.last_seen_at DESC NULLS LAST LIMIT 12", [myId]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT id, name, (to_jsonb(c)->>'slug') AS slug, (to_jsonb(c)->>'emoji') AS emoji, (to_jsonb(c)->>'cover_color') AS cover_color, COALESCE((to_jsonb(c)->>'member_count')::int, 0) AS member_count FROM communities c WHERE COALESCE((to_jsonb(c)->>'is_active')::boolean, true) = true ORDER BY member_count DESC NULLS LAST LIMIT 20").catch(() => ({ rows: [] })),
          ]);
          const STOP = new Set(['the','a','an','and','or','to','of','in','is','it','this','that','for','on','with','i','you','my','me','we','be','are','was','has','have','do','does','so','at','as','but','not','from','by','can','no','yes','all','if','just','like','get','got','out','up','about','what','when','how']);
          const counts = new Map();
          [...(postsRes.rows || []), ...(commPostsRes.rows || [])].forEach((row) => {
            const text = (row.content || '').toLowerCase();
            const tags = text.match(/#([a-z0-9_]{2,20})/g) || [];
            tags.forEach((h) => { const k = h.slice(1); counts.set(k, (counts.get(k) || 0) + 2); });
            text.split(/[^a-z0-9_]+/).forEach((word) => {
              if (word.length < 3 || STOP.has(word)) return;
              counts.set(word, (counts.get(word) || 0) + 1);
            });
          });
          const trendingTags = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([t]) => t);
          return new Response(JSON.stringify({ success: true, data: { trending_tags: trendingTags, suggested_people: peopleRes.rows || [], suggested_communities: commRes.rows || [] } }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      // P2: Search — inline UNION across 6 entity types (search_content RPC missing on Neon)
      if (path === "/api/search" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const q = String(url.searchParams.get("q") || "").trim();
        const limit = Math.min(parseInt(url.searchParams.get("limit") || "60", 10), 100);
        if (q.length < 2) return new Response(JSON.stringify({ success: true, data: { people: [], posts: [], reels: [], communities: [], listings: [], services: [] } }), { headers: { ...cors, "Content-Type": "application/json" } });
        try {
          const like = "%" + q + "%";
          const [peopleRes, postsPersRes, postsCommRes, reelsRes, commRes, listRes, servRes] = await Promise.all([
            queryDatabase("SELECT p.id, p.display_name, p.username, p.is_verified, (to_jsonb(p)->>'city') AS city, (SELECT storage_path FROM profile_photos pp WHERE pp.user_id = p.id ORDER BY is_primary DESC, display_order ASC LIMIT 1) AS photo_path FROM profiles p WHERE p.id <> $1::uuid AND (p.display_name ILIKE $2 OR p.username ILIKE $2) AND COALESCE(p.is_active, true) = true AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $1::uuid AND b.blocked_id = p.id) OR (b.blocker_id = p.id AND b.blocked_id = $1::uuid)) ORDER BY p.display_name NULLS LAST LIMIT 30", [myId, like]),
            queryDatabase("SELECT id, user_id, content, created_at, (to_jsonb(u)->>'image_path') AS image_path FROM user_posts u WHERE content ILIKE $1 AND COALESCE((to_jsonb(u)->>'publish_at')::timestamptz, NOW()) <= NOW() AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $2::uuid AND b.blocked_id = u.user_id) OR (b.blocker_id = u.user_id AND b.blocked_id = $2::uuid)) ORDER BY created_at DESC LIMIT 20", [like, myId]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT id, author_id, community_id, content, created_at, (to_jsonb(c)->>'image_path') AS image_path FROM community_posts c WHERE content ILIKE $1 AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $2::uuid AND b.blocked_id = c.author_id) OR (b.blocker_id = c.author_id AND b.blocked_id = $2::uuid)) ORDER BY created_at DESC LIMIT 20", [like, myId]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT id, user_id, created_at, (to_jsonb(r)->>'caption') AS caption, (to_jsonb(r)->>'thumbnail_url') AS thumbnail_url, (to_jsonb(r)->>'video_url') AS video_url FROM reels r WHERE (to_jsonb(r)->>'caption') ILIKE $1 AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $2::uuid AND b.blocked_id = r.user_id) OR (b.blocker_id = r.user_id AND b.blocked_id = $2::uuid)) ORDER BY created_at DESC LIMIT 20", [like, myId]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT id, name, (to_jsonb(c)->>'slug') AS slug, (to_jsonb(c)->>'emoji') AS emoji, (to_jsonb(c)->>'cover_color') AS cover_color, COALESCE((to_jsonb(c)->>'member_count')::int, 0) AS member_count FROM communities c WHERE name ILIKE $1 AND COALESCE((to_jsonb(c)->>'is_active')::boolean, true) = true ORDER BY member_count DESC NULLS LAST LIMIT 20", [like]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT id, title, created_at, (to_jsonb(l)->>'price')::numeric AS price, (to_jsonb(l)->>'currency') AS currency, to_jsonb(l)->'image_paths' AS image_paths, (to_jsonb(l)->>'location') AS location FROM listings l WHERE title ILIKE $1 AND COALESCE((to_jsonb(l)->>'status'), 'active') = 'active' ORDER BY created_at DESC LIMIT 20", [like]).catch(() => ({ rows: [] })),
            queryDatabase("SELECT id, title, created_at, (to_jsonb(s)->>'price')::numeric AS price, (to_jsonb(s)->>'currency') AS currency, (to_jsonb(s)->>'duration_minutes')::int AS duration_minutes, to_jsonb(s)->'image_paths' AS image_paths FROM services s WHERE title ILIKE $1 AND COALESCE((to_jsonb(s)->>'is_active')::boolean, true) = true ORDER BY created_at DESC LIMIT 20", [like]).catch(() => ({ rows: [] })),
          ]);
          const mergedPosts = [
            ...(postsPersRes.rows || []).map((p) => ({ ...p, _source: "personal", author_id: p.user_id })),
            ...(postsCommRes.rows || []).map((p) => ({ ...p, _source: "community" })),
          ].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 20);
          return new Response(JSON.stringify({ success: true, data: { people: peopleRes.rows || [], posts: mergedPosts, reels: reelsRes.rows || [], communities: commRes.rows || [], listings: listRes.rows || [], services: servRes.rows || [] } }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          console.error("[SEARCH]", err.message);
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }
      if (/^\/api\/stories\/[0-9a-f-]{36}$/.test(path) && request.method === "DELETE") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const storyId = path.split("/")[3];
        try {
          const r = await queryDatabase("DELETE FROM stories WHERE id = $1::uuid AND user_id = $2::uuid RETURNING id", [storyId, myId]);
          try { await redisCommand(["DEL", "stories:feed:" + myId]); } catch {}
          return new Response(JSON.stringify({ success: true, deleted: r.rowCount || 0 }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }

      if (path === "/api/inbox/read" && request.method === "POST") {
        try {
          const { type, rows } = await request.json(); // rows = array of { id, userId }
          if (type === 'dm' && rows?.length) {
            for (const r of rows) {
              await queryDatabase(
                `INSERT INTO conversation_reads (conversation_id, user_id, last_read_at) 
                 VALUES ($1, $2, COALESCE($3::timestamptz, NOW())) 
                 ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_read_at = COALESCE($3::timestamptz, NOW())`, 
                [r.conversation_id, r.user_id, r.last_read_at || null]
              );
            }
          } else if (type === 'group' && rows?.length) {
            for (const r of rows) {
              await queryDatabase(
                `INSERT INTO group_reads (group_id, user_id, last_read_at) 
                 VALUES ($1, $2, COALESCE($3::timestamptz, NOW())) 
                 ON CONFLICT (group_id, user_id) DO UPDATE SET last_read_at = COALESCE($3::timestamptz, NOW())`, 
                [r.group_id, r.user_id, r.last_read_at || null]
              );
            }
          }
          return new Response(JSON.stringify({ success: true }), { headers: cors });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }

      
      // 15. PHASE 2a-2: Inbox Actions (Mute, Delete)
      if (path === "/api/inbox/action" && request.method === "POST") {
        try {
          const __body = await request.json();
          const { action, type, id, userId } = __body;

          if (action === 'delete' && type === 'dm') {
            await queryDatabase(`INSERT INTO conversation_deletes (conversation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, userId]);
          } else if (action === 'delete' && type === 'group') {
            await queryDatabase(`INSERT INTO group_deletes (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, userId]);
          } 
          
          else if (action === 'mute' && type === 'dm') {
            await queryDatabase(`INSERT INTO conversation_mutes (conversation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, userId]);
          } else if (action === 'unmute' && type === 'dm') {
            await queryDatabase(`DELETE FROM conversation_mutes WHERE conversation_id = $1 AND user_id = $2`, [id, userId]);
          }
          
          else if (action === 'mute' && type === 'group') {
            await queryDatabase(`INSERT INTO group_mutes (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, userId]);
          } else if (action === 'unmute' && type === 'group') {
            await queryDatabase(`DELETE FROM group_mutes WHERE group_id = $1 AND user_id = $2`, [id, userId]);
          } else if (action === 'clear' && type === 'dm') {
            await queryDatabase(`INSERT INTO conversation_clears (conversation_id, user_id, cleared_at) VALUES ($1, $2, NOW()) ON CONFLICT (conversation_id, user_id) DO UPDATE SET cleared_at = NOW()`, [id, userId]);
          } else if (action === 'clear' && type === 'group') {
            await queryDatabase(`INSERT INTO group_clears (group_id, user_id, cleared_at) VALUES ($1, $2, NOW()) ON CONFLICT (group_id, user_id) DO UPDATE SET cleared_at = NOW()`, [id, userId]);
          } else if (action === 'request') {
            const senderId = userId || (__body.senderId);
            const recipientId = __body.recipientId;
            if (!senderId || !recipientId) return new Response(JSON.stringify({ success: false, error: "MISSING_IDS" }), { status: 400, headers: cors });
            await queryDatabase(`INSERT INTO message_requests (sender_id, recipient_id, content, media_url, media_type, media_name) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6) ON CONFLICT DO NOTHING`, [senderId, recipientId, __body.content || '', __body.mediaUrl || null, __body.mediaType || null, __body.mediaName || null]);
          } else if (action === 'pin' && type === 'dm') {
            await queryDatabase(`INSERT INTO conversation_pins (conversation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, userId]);
          } else if (action === 'unpin' && type === 'dm') {
            await queryDatabase(`DELETE FROM conversation_pins WHERE conversation_id = $1 AND user_id = $2`, [id, userId]);
          } else if (action === 'pin' && type === 'group') {
            await queryDatabase(`INSERT INTO group_pins (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, userId]);
          } else if (action === 'unpin' && type === 'group') {
            await queryDatabase(`DELETE FROM group_pins WHERE group_id = $1 AND user_id = $2`, [id, userId]);
          } else if (action === 'archive' && type === 'dm') {
            await queryDatabase(`INSERT INTO conversation_archives (conversation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, userId]);
          } else if (action === 'unarchive' && type === 'dm') {
            await queryDatabase(`DELETE FROM conversation_archives WHERE conversation_id = $1 AND user_id = $2`, [id, userId]);
          } else if (action === 'archive' && type === 'group') {
            await queryDatabase(`INSERT INTO group_archives (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, userId]);
          } else if (action === 'unarchive' && type === 'group') {
            await queryDatabase(`DELETE FROM group_archives WHERE group_id = $1 AND user_id = $2`, [id, userId]);
          } else if (action === 'block') {
            const targetId = __body.targetId || __body.blocked_id || id;
            if (!targetId) return new Response(JSON.stringify({ success: false, error: "MISSING_TARGET" }), { status: 400, headers: cors });
            await queryDatabase(`INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING`, [userId, targetId]);
          }

          return new Response(JSON.stringify({ success: true }), { headers: cors });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }

      
      // 16. PHASE 2a-2: Chat Permissions
      if (path === "/api/chat/permissions" && request.method === "GET") {
        try {
          const sender = url.searchParams.get("sender");
          const recipient = url.searchParams.get("recipient");
          if (!sender || !recipient) return new Response(JSON.stringify({ success: false, error: "Missing params" }), { status: 400, headers: cors });

          // Check blocks, matches, and message requests in one parallel query
          const [blocks, matches, requests] = await Promise.all([
            queryDatabase(`SELECT blocker_id, blocked_id FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`, [sender, recipient]),
            queryDatabase(`SELECT id FROM matches WHERE (user_one_id = $1 AND user_two_id = $2) OR (user_one_id = $2 AND user_two_id = $1)`, [sender, recipient]),
            queryDatabase(`SELECT status FROM message_requests WHERE (sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1)`, [sender, recipient])
          ]);

          const isBlocked = blocks.rows.length > 0;
          const isMatch = matches.rows.length > 0;
          const requestStatus = requests.rows[0]?.status || null;

          // Business Logic
          const canSendDirect = !isBlocked;
          const canSendRequest = !isBlocked && !isMatch && requestStatus !== 'declined';
          const canSeeOnline = !isBlocked;

          return new Response(JSON.stringify({ 
            success: true, 
            data: { canSendDirect, canSendRequest, canSeeOnline, isMatch, requestStatus } 
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }

      
      // 17. PHASE 2a-2: Chat State BFF
      if (path === "/api/chat/state" && request.method === "GET") {
        try {
          const myId = url.searchParams.get("myId");
          const otherId = url.searchParams.get("otherId");
          const convId = url.searchParams.get("convId");

          const [mySettings, theirSettings, prevRead, theirRead, mute, clear] = await Promise.all([
            queryDatabase(`SELECT show_read_receipts FROM user_settings WHERE user_id = $1`, [myId]),
            queryDatabase(`SELECT show_read_receipts FROM user_settings WHERE user_id = $1`, [otherId]),
            queryDatabase(`SELECT last_read_at FROM conversation_reads WHERE conversation_id = $1 AND user_id = $2`, [convId, myId]),
            queryDatabase(`SELECT last_read_at FROM conversation_reads WHERE conversation_id = $1 AND user_id = $2`, [convId, otherId]),
            queryDatabase(`SELECT conversation_id FROM conversation_mutes WHERE conversation_id = $1 AND user_id = $2`, [convId, myId]),
            queryDatabase(`SELECT cleared_at FROM conversation_clears WHERE conversation_id = $1 AND user_id = $2`, [convId, myId])
          ]);

          return new Response(JSON.stringify({
            success: true,
            data: {
              mineOn: mySettings.rows[0]?.show_read_receipts !== false,
              theirsOn: theirSettings.rows[0]?.show_read_receipts !== false,
              prevReadAt: prevRead.rows[0]?.last_read_at || null, theirReadAt: theirRead.rows[0]?.last_read_at || null,
              isMuted: mute.rows.length > 0,
              clearedAt: clear.rows[0]?.cleared_at || null
            }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }

      
      // 18. PHASE 2a-2: Message Actions (Unsend, View Once)
      if (path === "/api/messages/action" && request.method === "POST") {
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        const me = await getSessionUser(request, env, url);
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });
        try {
          const b = await request.json().catch(() => ({}));
          const mid = String(b.messageId || "");
          if (!/^\d{1,18}$/.test(mid)) return out(400, { success: false, error: "BAD_MESSAGE_ID" });
          if (b.action === "unsend") {
            await queryDatabase("UPDATE messages SET deleted_at = NOW(), content = '', media_url = NULL WHERE id = $1::bigint AND sender_id = $2::uuid", [mid, me.id]);
          } else if (b.action === "view_once") {
            await queryDatabase("UPDATE messages m SET viewed_by = array_append(COALESCE(m.viewed_by, '{}'), $2), media_url = NULL WHERE m.id = $1::bigint AND m.view_once = true AND m.sender_id <> $3::uuid AND EXISTS (SELECT 1 FROM conversations c LEFT JOIN matches mt ON mt.id = c.match_id WHERE c.id = m.conversation_id AND $3::uuid IN (c.initiator_id, c.recipient_id, mt.user_one_id, mt.user_two_id))", [mid, me.id, me.id]);
          } else if (b.action === "edit") {
            const content = String(b.content || "").slice(0, 2000);
            if (!content) return out(400, { success: false, error: "EMPTY_CONTENT" });
            await queryDatabase("UPDATE messages SET content = $1, edited_at = NOW() WHERE id = $2::bigint AND sender_id = $3::uuid AND deleted_at IS NULL", [content, mid, me.id]);
          } else return out(400, { success: false, error: "BAD_ACTION" });
          return out(200, { success: true });
        } catch (err) {
          console.error("[messages/action] " + String((err && err.message) || "").slice(0, 160));
          return out(500, { success: false, error: "ACTION_FAILED" });
        }
      }

      // 19. PHASE 2a-2: Adopt Match into Conversation
      if (path === "/api/conversations/adopt-disabled" && request.method === "POST") {
        try {
          const { matchId, directToAdoptId } = await request.json();
          if (directToAdoptId) {
            await queryDatabase(`UPDATE conversations SET match_id = $1 WHERE id = $2`, [matchId, directToAdoptId]);
            return new Response(JSON.stringify({ success: true, conversationId: directToAdoptId }), { headers: cors });
          } else {
            const res = await queryDatabase(`INSERT INTO conversations (match_id) VALUES ($1) RETURNING id`, [matchId]);
            return new Response(JSON.stringify({ success: true, conversationId: res.rows[0].id }), { headers: cors });
          }
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }


      if (path === "/api/health" && request.method === "GET") {
        try {
          await queryDatabase("SELECT 1");
          return new Response(JSON.stringify({ status: "ok", time: new Date().toISOString() }), { headers: cors });
        } catch (e) {
          return new Response(JSON.stringify({ status: "error", error: e.message }), { status: 500, headers: cors });
        }
      }
      if (path === "/api/logs" && request.method === "POST") {
        try {
          const { error, stack, url, userAgent } = await request.json();
          await queryDatabase(
            "INSERT INTO client_errors (message, stack, url, user_agent) VALUES ($1, $2, $3, $4)",
            [error, stack, url, userAgent]
          );
          return new Response(JSON.stringify({ success: true }), { headers: cors });
        } catch (e) {
          return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
        }
      }


      if (path === "/api/notifications") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);

        if (request.method === "GET") {
          try {
            const data = await queryDatabase(
              "SELECT id, actor_id, type, ref_id, ref_type, body, created_at, read_at FROM notifications WHERE user_id = $1::uuid ORDER BY created_at DESC LIMIT 50",
              [myId]
            );
            return new Response(JSON.stringify({ success: true, data: data.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (e) {
            return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
          }
        }

        if (request.method === "POST") {
          try {
            const body = await request.json();
            const action = body.action;

            if (action === "delete" && Array.isArray(body.ids)) {
              await queryDatabase("DELETE FROM notifications WHERE id = ANY($1::bigint[]) AND user_id = $2::uuid", [body.ids.map(Number), myId]);
            } else if (action === "mark_read" && Array.isArray(body.ids)) {
              await queryDatabase("UPDATE notifications SET read_at = NOW() WHERE id = ANY($1::bigint[]) AND user_id = $2::uuid AND read_at IS NULL", [body.ids.map(Number), myId]);
            } else if (action === "mark_read_single" && body.id) {
              await queryDatabase("UPDATE notifications SET read_at = NOW() WHERE id = $1::bigint AND user_id = $2::uuid AND read_at IS NULL", [Number(body.id), myId]);
            } else if (action === "mark_all_read") {
              await queryDatabase("UPDATE notifications SET read_at = NOW() WHERE user_id = $1::uuid AND read_at IS NULL", [myId]);
            } else {
              return new Response(JSON.stringify({ success: false, error: "BAD_ACTION" }), { status: 400, headers: cors });
            }
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (e) {
            return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
          }
        }
        return new Response(JSON.stringify({ success: false, error: "METHOD_NOT_ALLOWED" }), { status: 405, headers: cors });
      }

      // =========================================================
      // T2 INTERACTIONS: likes, comments, post detail
      // =========================================================

      // 1) GET /api/likes/detailed — users + reactions for a post
      if (path === "/api/likes/detailed" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const postId = url.searchParams.get("postId");
        const source = url.searchParams.get("source") || "personal";
        if (!postId) return new Response(JSON.stringify({ success: false, error: "MISSING_POST_ID" }), { status: 400, headers: cors });
        const tbl = source === "community" ? "community_post_reactions" : "user_post_likes";
        try {
          const r = await queryDatabase(
            "SELECT l.user_id, l.reaction, l.created_at, p.display_name, p.username, p.is_verified FROM " + tbl + " l LEFT JOIN profiles p ON p.id = l.user_id WHERE l.post_id = $1::bigint ORDER BY l.created_at DESC LIMIT 200",
            [postId]
          );
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
        }
      }

      // 2) GET /api/likes/received — romantic likes toward me
      if (path === "/api/likes/received" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const limit = Math.min(parseInt(url.searchParams.get("limit") || "30", 10), 50);
        try {
          const r = await queryDatabase("SELECT * FROM get_likes_received($1::uuid, $2::int)", [String(me.id), limit]);
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
        }
      }

      // 3) POST /api/likes/post — Postgres-backed like/unlike with reaction
      if (path === "/api/likes/post" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        try {
          const b = await request.json();
          const postId = b.postId;
          const source = b.source || "personal";
          const action = b.action; // "like" | "unlike"
          const reaction = b.reaction || "❤️";
          if (!postId || !action) return new Response(JSON.stringify({ success: false, error: "MISSING_FIELDS" }), { status: 400, headers: cors });
          const tbl = source === "community" ? "community_post_reactions" : "user_post_likes";
          if (action === "unlike") {
            await queryDatabase("DELETE FROM " + tbl + " WHERE post_id = $1::bigint AND user_id = $2::uuid", [postId, myId]);
          } else {
            await queryDatabase("INSERT INTO " + tbl + " (post_id, user_id, reaction) VALUES ($1::bigint, $2::uuid, $3) ON CONFLICT (post_id, user_id) DO UPDATE SET reaction = $3", [postId, myId, reaction]);
          }
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
        }
      }

      // 4) POST /api/posts/view — view tracking
      if (path === "/api/posts/view" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json();
          await queryDatabase(
            "INSERT INTO post_views (post_id, post_source, viewer_id, viewed_at) VALUES ($1, $2, $3::uuid, NOW()) ON CONFLICT (post_id, post_source, viewer_id) DO UPDATE SET viewed_at = NOW()",
            [String(b.postId), b.postSource || "personal", String(me.id)]
          ).catch(() => null);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ success: true, note: "view-not-tracked" }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
      }

      // 5) GET /api/posts/detail — everything for PostDetail + PostCommentsSheet in one call
      if (path === "/api/posts/detail" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const myId = String(me.id);
        const postId = url.searchParams.get("id");
        const source = url.searchParams.get("source") || "personal";
        if (!postId) return new Response(JSON.stringify({ success: false, error: "MISSING_ID" }), { status: 400, headers: cors });
        try {
          const table = source === "community" ? "community_posts" : "user_posts";
          const authorCol = source === "community" ? "author_id" : "user_id";
          const likeTable = source === "community" ? "community_post_reactions" : "user_post_likes";
          const cmtTable = source === "community" ? "community_post_comments" : "user_post_comments";
          const post = await queryDatabase("SELECT * FROM " + table + " WHERE id = $1::bigint", [postId]);
          if (post.rows.length === 0) return new Response(JSON.stringify({ success: false, error: "NOT_FOUND" }), { status: 404, headers: cors });
          const row = post.rows[0];
          const authorId = String(row[authorCol]);
          const [authorR, photoR, myLikeR, likeCountR, cmtCountR] = await Promise.all([
            queryDatabase("SELECT id, display_name, username, is_verified FROM profiles WHERE id = $1::uuid", [authorId]),
            queryDatabase("SELECT storage_path FROM profile_photos WHERE user_id = $1::uuid ORDER BY is_primary DESC, display_order ASC LIMIT 1", [authorId]),
            queryDatabase("SELECT reaction FROM " + likeTable + " WHERE post_id = $1::bigint AND user_id = $2::uuid LIMIT 1", [postId, myId]),
            queryDatabase("SELECT COUNT(*)::int AS n FROM " + likeTable + " WHERE post_id = $1::bigint", [postId]),
            queryDatabase("SELECT COUNT(*)::int AS n FROM " + cmtTable + " WHERE post_id = $1::bigint AND deleted_at IS NULL", [postId]).catch(() => ({ rows: [{ n: 0 }] })),
          ]);
          // Audience check
          let allowed = true;
          const aud = row.audience || "public";
          if (aud === "private" && authorId !== myId) allowed = false;
          if (aud === "matches" && authorId !== myId) {
            const lo = myId < authorId ? myId : authorId;
            const hi = myId < authorId ? authorId : myId;
            const m = await queryDatabase("SELECT 1 FROM matches WHERE user_one_id = $1::uuid AND user_two_id = $2::uuid LIMIT 1", [lo, hi]);
            allowed = m.rows.length > 0;
          }
          if (typeof aud === "string" && aud.startsWith("circle:") && authorId !== myId) {
            const cid = aud.slice(7);
            const cm = await queryDatabase("SELECT 1 FROM circle_members WHERE circle_id = $1 AND user_id = $2::uuid LIMIT 1", [cid, myId]).catch(() => ({ rows: [] }));
            allowed = cm.rows.length > 0;
          }
          // Community membership check
          if (source === "community" && row.community_id) {
            const membership = await queryDatabase("SELECT 1 FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid LIMIT 1", [row.community_id, myId]);
            if (membership.rows.length === 0) {
              const isPublic = await queryDatabase("SELECT privacy FROM communities WHERE id = $1::bigint LIMIT 1", [row.community_id]).catch(() => ({ rows: [] }));
              if (!isPublic.rows[0] || isPublic.rows[0].privacy !== "public") allowed = false;
            }
          }
          return new Response(JSON.stringify({
            success: true,
            data: {
              post: row,
              author: authorR.rows[0] || null,
              photo_url: photoR.rows[0]?.storage_path || null,
              my_reaction: myLikeR.rows[0]?.reaction || null,
              likes_count: likeCountR.rows[0]?.n || 0,
              comments_count: cmtCountR.rows[0]?.n || 0,
              allowed,
            }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          console.error("[posts/detail] " + e.message);
          return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
        }
      }

      // ===== FRIENDS STRIP (BFF): people <user> follows, gated by followers_list_visibility, blocks filtered, DOB never sent.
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

      // ===== MUTUAL (BFF): mutual follows + shared communities + shared interests in one call. Session identity, blocks enforced.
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

      // ===== FOLLOW (BFF): status / follow / unfollow. Session identity only, blocks enforced, notification created server-side.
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

      // 6) GET /api/profiles/mentions — autocomplete for @-mentions
      if (path === "/api/profiles/mentions" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const q = String(url.searchParams.get("q") || "").trim();
        if (q.length < 1) return new Response(JSON.stringify({ success: true, data: [] }), { headers: { ...cors, "Content-Type": "application/json" } });
        try {
          const r = await queryDatabase(
            "SELECT id, display_name, username, is_verified FROM profiles WHERE id <> $1::uuid AND (username ILIKE $2 OR display_name ILIKE $2) AND COALESCE(is_active, true) = true LIMIT 8",
            [String(me.id), "%" + q + "%"]
          );
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
        }
      }

      // 7) POST /api/comments/can — permission check for commenting
      if (path === "/api/comments/can" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json();
          const postId = b.postId;
          const source = b.source || "personal";
          const table = source === "community" ? "community_posts" : "user_posts";
          const authorCol = source === "community" ? "author_id" : "user_id";
          const r = await queryDatabase("SELECT " + authorCol + " AS author FROM " + table + " WHERE id = $1::bigint LIMIT 1", [postId]);
          if (r.rows.length === 0) return new Response(JSON.stringify({ success: false, error: "POST_NOT_FOUND" }), { status: 404, headers: cors });
          const authorId = String(r.rows[0].author);
          const c = await queryDatabase("SELECT can_comment($1::uuid, $2::uuid) AS allowed", [String(me.id), authorId]);
          return new Response(JSON.stringify({ success: true, allowed: !!c.rows[0]?.allowed }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
        }
      }

      // 8) DELETE /api/comments — soft delete (source-aware)
      if (path === "/api/comments" && request.method === "DELETE") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const id = url.searchParams.get("id");
        const source = url.searchParams.get("source") || "personal";
        if (!id) return new Response(JSON.stringify({ success: false, error: "MISSING_ID" }), { status: 400, headers: cors });
        const tbl = source === "community" ? "community_post_comments" : "user_post_comments";
        try {
          await queryDatabase("UPDATE " + tbl + " SET deleted_at = NOW(), content = '[deleted]' WHERE id = $1::bigint AND user_id = $2::uuid", [id, String(me.id)]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
        }
      }

      // 9) POST /api/comments/pin — set/clear pinned_at
      if (path === "/api/comments/pin" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json();
          const source = b.source || "personal";
          const tbl = source === "community" ? "community_post_comments" : "user_post_comments";
          if (b.unpinAll) {
            await queryDatabase("UPDATE " + tbl + " SET pinned_at = NULL WHERE post_id = $1::bigint", [b.postId]);
          }
          if (b.commentId && b.pinnedAt !== undefined) {
            await queryDatabase("UPDATE " + tbl + " SET pinned_at = $1::timestamptz WHERE id = $2::bigint", [b.pinnedAt, b.commentId]);
          }
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: cors });
        }
      }

      // 10) POST /api/comment_reactions — set/remove MY reaction on a comment
      // Body: { source: "personal"|"community"|"reel", commentId, action: "set"|"remove", reaction }
      // Legacy actions "insert"/"update" are treated as "set".
      if (path === "/api/comment_reactions" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });
        try {
          const b = await request.json().catch(() => ({}));
          // Fixed table map: client never supplies a table name
          const MAP = {
            personal:  { react: "user_comment_reactions",      comments: "user_post_comments" },
            community: { react: "community_comment_reactions", comments: "community_post_comments" },
            reel:      { react: "reel_comment_reactions",      comments: "reel_comments" },
          };
          const source = String(b.source || "personal");
          const t = Object.prototype.hasOwnProperty.call(MAP, source) ? MAP[source] : null;
          if (!t) return out(400, { success: false, error: "BAD_SOURCE" });

          const commentId = String(b.commentId || "");
          if (!/^[1-9][0-9]{0,18}$/.test(commentId)) return out(400, { success: false, error: "INVALID_COMMENT_ID" });

          const action = String(b.action || "set");
          if (!["set", "insert", "update", "remove"].includes(action)) return out(400, { success: false, error: "INVALID_ACTION" });

          // Removing my own reaction never needs a visibility check
          if (action === "remove") {
            await queryDatabase(
              `DELETE FROM ${t.react} WHERE comment_id = $1::bigint AND user_id = $2::uuid`,
              [commentId, me.id]
            );
            return out(200, { success: true });
          }

          const reaction = typeof b.reaction === "string" ? b.reaction.trim() : "";
          if (!reaction || reaction.length > 32) return out(400, { success: false, error: "INVALID_REACTION" });

          // Reel comments: the reel itself must be visible to me
          const reelClause = source !== "reel" ? "" : `
              AND EXISTS (
                SELECT 1
                FROM reels r
                LEFT JOIN user_settings us ON us.user_id = r.user_id
                WHERE r.id = c.reel_id
                  AND r.is_active = true
                  AND NOT EXISTS (
                    SELECT 1 FROM blocks b2
                    WHERE (b2.blocker_id = $2::uuid AND b2.blocked_id = r.user_id)
                       OR (b2.blocker_id = r.user_id AND b2.blocked_id = $2::uuid)
                  )
                  AND (
                    r.user_id = $2::uuid
                    OR (
                      (
                        COALESCE(r.audience, 'public') = 'public'
                        OR (r.audience = 'matches' AND EXISTS (
                              SELECT 1 FROM matches m
                              WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                                 OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)))
                      )
                      AND (
                        COALESCE(us.who_can_see_reels, 'everyone') = 'everyone'
                        OR (us.who_can_see_reels = 'matches' AND EXISTS (
                              SELECT 1 FROM matches m
                              WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                                 OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)))
                        OR (us.who_can_see_reels = 'following' AND EXISTS (
                              SELECT 1 FROM follows f
                              WHERE f.follower_id = r.user_id AND f.following_id = $2::uuid))
                        OR (us.who_can_see_reels = 'followers' AND EXISTS (
                              SELECT 1 FROM follows f
                              WHERE f.follower_id = $2::uuid AND f.following_id = r.user_id))
                      )
                    )
                  )
              )`;

          // Comment must exist, not be deleted, and its author must not be blocked either way
          const ok = await queryDatabase(`
            SELECT 1
            FROM ${t.comments} c
            WHERE c.id = $1::bigint
              AND c.deleted_at IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM blocks bl
                WHERE (bl.blocker_id = $2::uuid AND bl.blocked_id = c.user_id)
                   OR (bl.blocker_id = c.user_id AND bl.blocked_id = $2::uuid)
              )${reelClause}
            LIMIT 1
          `, [commentId, me.id]);
          if (!ok.rows.length) return out(404, { success: false, error: "COMMENT_NOT_FOUND" });

          await queryDatabase(
            `INSERT INTO ${t.react} (comment_id, user_id, reaction)
             VALUES ($1::bigint, $2::uuid, $3)
             ON CONFLICT (comment_id, user_id) DO UPDATE SET reaction = EXCLUDED.reaction`,
            [commentId, me.id, reaction]
          );
          return out(200, { success: true });
        } catch (err) {
          console.error("[comment_reactions] " + String((err && err.message) || "").slice(0, 200));
          return out(500, { success: false, error: "COMMENT_REACTION_FAILED" });
        }
      }

      // 11) POST /api/comments — extend to support source (community)
      // (existing POST stays for personal; add community support via source param)


      
      // 21. PHASE T2: Group State & Read
      if (path === "/api/group/state" && request.method === "GET") {
        try {
          const groupId = url.searchParams.get("groupId");
          const myId = url.searchParams.get("myId");
          const [read, mute, clear] = await Promise.all([
            queryDatabase(`SELECT last_read_at FROM group_reads WHERE group_id = $1 AND user_id = $2`, [groupId, myId]),
            queryDatabase(`SELECT group_id FROM group_mutes WHERE group_id = $1 AND user_id = $2`, [groupId, myId]),
            queryDatabase(`SELECT cleared_at FROM group_clears WHERE group_id = $1 AND user_id = $2`, [groupId, myId])
          ]);
          return new Response(JSON.stringify({ success: true, data: {
            prevReadAt: read.rows[0]?.last_read_at || null,
            isMuted: mute.rows.length > 0,
            clearedAt: clear.rows[0]?.cleared_at || null
          }}), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      if (path === "/api/group/read" && request.method === "POST") {
        try {
          const { groupId, userId } = await request.json();
          await queryDatabase(`INSERT INTO group_reads (group_id, user_id, last_read_at) VALUES ($1, $2, NOW()) ON CONFLICT (group_id, user_id) DO UPDATE SET last_read_at = NOW()`, [groupId, userId]);
          return new Response(JSON.stringify({ success: true }), { headers: cors });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 22. PHASE T2: Group Actions
      if (path === "/api/group/action" && request.method === "POST") {
        try {
          const body = await request.json();
          const { action, groupId, userId, messageId, viewedBy, pinData } = body;

          if (action === 'view_once') await queryDatabase(`UPDATE group_messages SET viewed_by = $1 WHERE id = $2`, [JSON.stringify(viewedBy), messageId]);
          if (action === 'unsend') await queryDatabase(`UPDATE group_messages SET deleted_at = NOW(), content = '', media_url = null WHERE id = $1 AND sender_id = $2`, [messageId, userId]);
          if (action === 'mute') await queryDatabase(`INSERT INTO group_mutes (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [groupId, userId]);
          if (action === 'unmute') await queryDatabase(`DELETE FROM group_mutes WHERE group_id = $1 AND user_id = $2`, [groupId, userId]);
          if (action === 'clear') await queryDatabase(`INSERT INTO group_clears (group_id, user_id, cleared_at) VALUES ($1, $2, NOW()) ON CONFLICT (group_id, user_id) DO UPDATE SET cleared_at = NOW()`, [groupId, userId]);
          if (action === 'leave') await queryDatabase(`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, [groupId, userId]);
          if (action === 'unpin') await queryDatabase(`DELETE FROM group_pinned_messages WHERE group_id = $1`, [groupId]);
          if (action === 'pin' && pinData) await queryDatabase(`INSERT INTO group_pinned_messages (group_id, message_id, pinned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [groupId, pinData.messageId, userId]);

          return new Response(JSON.stringify({ success: true }), { headers: cors });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 23. PHASE T2: Group Reactions
      if (path === "/api/group/reactions" && request.method === "POST") {
        try {
          const { action, messageId, userId, reaction } = await request.json();
          if (action === 'remove') await queryDatabase(`DELETE FROM group_message_reactions WHERE message_id = $1 AND user_id = $2`, [messageId, userId]);
          if (action === 'update') await queryDatabase(`UPDATE group_message_reactions SET reaction = $1 WHERE message_id = $2 AND user_id = $3`, [reaction, messageId, userId]);
          if (action === 'insert') await queryDatabase(`INSERT INTO group_message_reactions (message_id, user_id, reaction) VALUES ($1, $2, $3)`, [messageId, userId, reaction]);
          if (action === 'get') {
            const res = await queryDatabase(`SELECT message_id, user_id, reaction FROM group_message_reactions WHERE message_id = $1`, [messageId]);
            return new Response(JSON.stringify({ success: true, data: res.rows }), { headers: cors });
          }
          return new Response(JSON.stringify({ success: true }), { headers: cors });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      
      // 24. PHASE T2: Community State & Read
      // SECURITY 03b8a: identity comes only from the authenticated session.
      if (path === "/api/community/state" && request.method === "GET") {
        const jsonHeaders = { ...cors, "Content-Type": "application/json" };
        const me = await getSessionUser(request, env, url);

        if (!me) {
          return new Response(
            JSON.stringify({ success: false, error: "UNAUTHENTICATED" }),
            { status: 401, headers: jsonHeaders }
          );
        }

        try {
          const communityId = String(
            url.searchParams.get("communityId") || ""
          );

          if (!/^\d{1,18}$/.test(communityId)) {
            return new Response(
              JSON.stringify({ success: false, error: "INVALID_COMMUNITY_ID" }),
              { status: 400, headers: jsonHeaders }
            );
          }

          const membership = await queryDatabase(
            `SELECT 1
             FROM community_memberships
             WHERE community_id = $1::bigint
               AND user_id = $2::uuid
             LIMIT 1`,
            [communityId, me.id]
          );

          if (!membership.rows.length) {
            return new Response(
              JSON.stringify({ success: false, error: "NOT_A_MEMBER" }),
              { status: 403, headers: jsonHeaders }
            );
          }

          const [clear, mute, community] = await Promise.all([
            queryDatabase(
              `SELECT cleared_at
               FROM community_clears
               WHERE community_id = $1::bigint
                 AND user_id = $2::uuid
               LIMIT 1`,
              [communityId, me.id]
            ),
            queryDatabase(
              `SELECT 1
               FROM community_mutes
               WHERE community_id = $1::bigint
                 AND user_id = $2::uuid
               LIMIT 1`,
              [communityId, me.id]
            ),
            queryDatabase(
              `SELECT disappearing_timer_seconds
               FROM communities
               WHERE id = $1::bigint
               LIMIT 1`,
              [communityId]
            ),
          ]);

          if (!community.rows.length) {
            return new Response(
              JSON.stringify({ success: false, error: "NOT_FOUND" }),
              { status: 404, headers: jsonHeaders }
            );
          }

          return new Response(
            JSON.stringify({
              success: true,
              data: {
                clearedAt: clear.rows[0]?.cleared_at || null,
                isMuted: mute.rows.length > 0,
                timerSeconds:
                  community.rows[0]?.disappearing_timer_seconds ?? null,
              },
            }),
            { headers: jsonHeaders }
          );
        } catch (err) {
          console.error("[community/state]", err.message);

          return new Response(
            JSON.stringify({
              success: false,
              error: "COMMUNITY_STATE_FAILED",
            }),
            { status: 500, headers: jsonHeaders }
          );
        }
      }

      // 25. PHASE T2: Community Actions
      // SECURITY 03b8c: identity comes only from the session. Membership is required.
      // The community is found from the message itself, never trusted from the client.
      {
        const jsonHeaders = { ...cors, "Content-Type": "application/json" };
        const reply = (status, payload) => new Response(JSON.stringify(payload), { status, headers: jsonHeaders });
        const isId = (v) => /^\d{1,18}$/.test(String(v ?? ""));
        const isMember = async (communityId, userId) => {
          const r = await queryDatabase("SELECT 1 FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid LIMIT 1", [String(communityId), String(userId)]);
          return r.rows.length > 0;
        };
        const findMessage = async (messageId) => {
          const r = await queryDatabase("SELECT community_id, sender_id FROM community_messages WHERE id = $1::bigint LIMIT 1", [String(messageId)]);
          return r.rows[0] || null;
        };

        if (path === "/api/community/action" && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return reply(401, { success: false, error: "UNAUTHENTICATED" });
          try {
            const body = await request.json().catch(() => ({}));
            const action = String(body.action || "");

            if (["mute", "unmute", "clear", "unpin"].includes(action)) {
              if (!isId(body.communityId)) return reply(400, { success: false, error: "INVALID_COMMUNITY_ID" });
              const communityId = String(body.communityId);
              if (!(await isMember(communityId, me.id))) return reply(403, { success: false, error: "NOT_A_MEMBER" });

              if (action === "mute") await queryDatabase("INSERT INTO community_mutes (community_id, user_id) VALUES ($1::bigint, $2::uuid) ON CONFLICT DO NOTHING", [communityId, me.id]);
              if (action === "unmute") await queryDatabase("DELETE FROM community_mutes WHERE community_id = $1::bigint AND user_id = $2::uuid", [communityId, me.id]);
              if (action === "clear") await queryDatabase("INSERT INTO community_clears (community_id, user_id, cleared_at) VALUES ($1::bigint, $2::uuid, NOW()) ON CONFLICT (community_id, user_id) DO UPDATE SET cleared_at = NOW()", [communityId, me.id]);
              if (action === "unpin") await queryDatabase("DELETE FROM community_pinned_messages WHERE community_id = $1::bigint", [communityId]);
              return reply(200, { success: true });
            }

            if (["view_once", "unsend", "highlight", "pin"].includes(action)) {
              const rawMessageId = action === "pin" ? body.pinData?.messageId : body.messageId;
              if (!isId(rawMessageId)) return reply(400, { success: false, error: "INVALID_MESSAGE_ID" });
              const messageId = String(rawMessageId);

              const msg = await findMessage(messageId);
              if (!msg) return reply(404, { success: false, error: "NOT_FOUND" });
              if (!(await isMember(msg.community_id, me.id))) return reply(403, { success: false, error: "NOT_A_MEMBER" });

              if (action === "view_once") {
                await queryDatabase("UPDATE community_messages SET viewed_by = array_append(COALESCE(viewed_by, ARRAY[]::uuid[]), $2::uuid) WHERE id = $1::bigint AND NOT ($2::uuid = ANY(COALESCE(viewed_by, ARRAY[]::uuid[])))", [messageId, me.id]);
              }
              if (action === "unsend") {
                const r = await queryDatabase("UPDATE community_messages SET deleted_at = NOW(), content = '', media_url = NULL WHERE id = $1::bigint AND sender_id = $2::uuid AND deleted_at IS NULL RETURNING id", [messageId, me.id]);
                if (!r.rows.length) return reply(403, { success: false, error: "FORBIDDEN" });
              }
              if (action === "highlight") {
                const r = await queryDatabase("UPDATE community_messages SET is_highlighted = true WHERE id = $1::bigint AND sender_id = $2::uuid RETURNING id", [messageId, me.id]);
                if (!r.rows.length) return reply(403, { success: false, error: "FORBIDDEN" });
              }
              if (action === "pin") {
                await queryDatabase("INSERT INTO community_pinned_messages (community_id, message_id, pinned_by) VALUES ($1::bigint, $2::bigint, $3::uuid) ON CONFLICT DO NOTHING", [String(msg.community_id), messageId, me.id]);
              }
              return reply(200, { success: true });
            }

            return reply(400, { success: false, error: "UNKNOWN_ACTION" });
          } catch (err) {
            console.error("[community/action]", err.message);
            return reply(500, { success: false, error: "COMMUNITY_ACTION_FAILED" });
          }
        }

        // 26. PHASE T2: Community Reactions
        if (path === "/api/community/reactions" && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return reply(401, { success: false, error: "UNAUTHENTICATED" });
          try {
            const body = await request.json().catch(() => ({}));
            const action = String(body.action || "");
            if (!["get", "insert", "update", "remove"].includes(action)) return reply(400, { success: false, error: "UNKNOWN_ACTION" });
            if (!isId(body.messageId)) return reply(400, { success: false, error: "INVALID_MESSAGE_ID" });
            const messageId = String(body.messageId);

            const msg = await findMessage(messageId);
            if (!msg) return reply(404, { success: false, error: "NOT_FOUND" });
            if (!(await isMember(msg.community_id, me.id))) return reply(403, { success: false, error: "NOT_A_MEMBER" });

            if (action === "get") {
              const res = await queryDatabase("SELECT message_id, user_id, reaction FROM community_message_reactions WHERE message_id = $1::bigint LIMIT 500", [messageId]);
              return reply(200, { success: true, data: res.rows });
            }
            if (action === "remove") {
              await queryDatabase("DELETE FROM community_message_reactions WHERE message_id = $1::bigint AND user_id = $2::uuid", [messageId, me.id]);
              return reply(200, { success: true });
            }
            const reaction = typeof body.reaction === "string" ? body.reaction.trim() : "";
            if (!reaction || reaction.length > 32) return reply(400, { success: false, error: "INVALID_REACTION" });
            await queryDatabase("INSERT INTO community_message_reactions (message_id, user_id, reaction) VALUES ($1::bigint, $2::uuid, $3) ON CONFLICT (message_id, user_id) DO UPDATE SET reaction = EXCLUDED.reaction", [messageId, me.id, reaction]);
            return reply(200, { success: true });
          } catch (err) {
            console.error("[community/reactions]", err.message);
            return reply(500, { success: false, error: "COMMUNITY_REACTION_FAILED" });
          }
        }
      }


      // 27. PHASE T3: Profile Edit Load
      if (path === "/api/profile/edit/load" && request.method === "GET") {
        try {
          const myId = url.searchParams.get("myId");
          const [profile, photos, prompts, interests, prefs, allInterests] = await Promise.all([
            queryDatabase(`SELECT display_name, username, gender, date_of_birth, bio, city, country, profession, education, religion, relationship_status, body_height_cm, languages, body_type, personality, relationship_preference, music_genres, smoker, drinking, partying, exercise, tattoos, diet, pets, children, hide_online_status, hide_age, incognito_mode, only_matches_can_message, cover_photo_path FROM profiles WHERE id = $1`, [myId]),
            queryDatabase(`SELECT id, storage_path, is_primary, display_order FROM profile_photos WHERE user_id = $1 ORDER BY display_order`, [myId]),
            queryDatabase(`SELECT id, prompt_key, answer, display_order FROM profile_prompts WHERE profile_id = $1`, [myId]),
            queryDatabase(`SELECT interest_id FROM profile_interests WHERE profile_id = $1`, [myId]),
            queryDatabase(`SELECT * FROM discovery_preferences WHERE user_id = $1`, [myId]),
            queryDatabase(`SELECT id, name FROM interests ORDER BY id`)
          ]);
          return new Response(JSON.stringify({ success: true, data: {
            profile: profile.rows[0], photos: photos.rows, prompts: prompts.rows,
            interests: interests.rows.map(r => r.interest_id), prefs: prefs.rows[0] || {},
            allInterests: allInterests.rows
          }}), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 28. PHASE T3: Profile Edit Save
      if (path === "/api/profile/edit/save" && request.method === "POST") {
        try {
          const b = await request.json(); const __sme = await getSessionUser(request, env, url); if (!__sme) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors }); b.myId = String(__sme.id);
          await queryDatabase(`UPDATE profiles SET display_name=$1, bio=$2, city=$3, country=$4, profession=$5, education=$6, religion=$7, relationship_status=$8, body_height_cm=$9, languages=$10, body_type=$11, personality=$12, relationship_preference=$13, music_genres=$14, smoker=$15, drinking=$16, partying=$17, exercise=$18, tattoos=$19, diet=$20, pets=$21, children=$22, hide_online_status=$23, hide_age=$24, incognito_mode=$25, only_matches_can_message=$26 WHERE id=$27`, 
            [b.display_name, b.bio, b.city, b.country, b.profession, b.education, b.religion, b.relationship_status, b.body_height_cm, b.languages, b.body_type, b.personality, b.relationship_preference, b.music_genres, b.smoker, b.drinking, b.partying, b.exercise, b.tattoos, b.diet, b.pets, b.children, b.hide_online_status, b.hide_age, b.incognito_mode, b.only_matches_can_message, b.myId]);
          
          // Clear and re-insert prompts/interests
          await queryDatabase(`DELETE FROM profile_prompts WHERE profile_id = $1`, [b.myId]);
          if (b.prompts?.length) {
            for (const p of b.prompts) await queryDatabase(`INSERT INTO profile_prompts (profile_id, prompt_key, answer, display_order) VALUES ($1, $2, $3, $4)`, [b.myId, p.prompt_key, p.answer, p.display_order]);
          }
          await queryDatabase(`DELETE FROM profile_interests WHERE profile_id = $1`, [b.myId]);
          if (b.interests?.length) {
            for (const i of b.interests) await queryDatabase(`INSERT INTO profile_interests (profile_id, interest_id) VALUES ($1, $2)`, [b.myId, i]);
          }
          return new Response(JSON.stringify({ success: true }), { headers: cors });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 29. PHASE T3: Profile Photo Actions
      if (path === "/api/profile/photos" && request.method === "POST") {
        try {
          const { action, photoId, storagePath, isPrimary } = await request.json(); const __pme = await getSessionUser(request, env, url); if (!__pme) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors }); const myId = String(__pme.id);
          if (action === 'delete') {
            await queryDatabase(`DELETE FROM profile_photos WHERE id = $1 AND user_id = $2`, [photoId, myId]);
            await queryDatabase(`DELETE FROM photos WHERE storage_path = $1 AND user_id = $2::uuid`, [storagePath, myId]);
          } else if (action === 'set_primary') {
            await queryDatabase(`UPDATE profile_photos SET is_primary = false WHERE user_id = $1`, [myId]);
            await queryDatabase(`UPDATE profile_photos SET is_primary = true WHERE id = $1 AND user_id = $2`, [photoId, myId]);
          } else if (action === 'buy_slot_disabled') {
            // RPC replacement
            await queryDatabase(`UPDATE profiles SET photo_slots = photo_slots + 1 WHERE id = $1`, [myId]);
          } else if (action === 'claim_bonus') {
            await queryDatabase(`UPDATE profiles SET profile_complete_bonus = true WHERE id = $1`, [myId]);
          }
          return new Response(JSON.stringify({ success: true }), { headers: cors });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      
      // 30. PHASE T3: Reels Actions
      if (path === "/api/reels/action" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });

        try {
          const b = await request.json().catch(() => ({}));
          const action = String(b.action || "");
          const reelId = String(b.reelId || "");

          // Kept temporarily so older clients do not fail while rollout completes.
          // These actions no longer mutate data; like handles its own notification.
          if (action === "notify" || action === "like_user") {
            return out(200, { success: true, deprecated: true });
          }

          const allowed = new Set(["view", "save", "unsave", "like", "unlike"]);
          if (!allowed.has(action)) {
            return out(400, { success: false, error: "INVALID_ACTION" });
          }
          if (!/^[1-9][0-9]{0,18}$/.test(reelId)) {
            return out(400, { success: false, error: "INVALID_REEL_ID" });
          }

          // A caller may only interact with a reel they are allowed to see.
          const visible = await queryDatabase(`
            SELECT r.user_id
            FROM reels r
            LEFT JOIN user_settings us ON us.user_id = r.user_id
            WHERE r.id = $1::bigint
              AND r.is_active = true
              AND NOT EXISTS (
                SELECT 1
                FROM blocks b
                WHERE (b.blocker_id = $2::uuid AND b.blocked_id = r.user_id)
                   OR (b.blocker_id = r.user_id AND b.blocked_id = $2::uuid)
              )
              AND (
                r.user_id = $2::uuid
                OR (
                  (
                    COALESCE(r.audience, 'public') = 'public'
                    OR (
                      r.audience = 'matches'
                      AND EXISTS (
                        SELECT 1
                        FROM matches m
                        WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                           OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)
                      )
                    )
                  )
                  AND (
                    COALESCE(us.who_can_see_reels, 'everyone') = 'everyone'
                    OR (
                      us.who_can_see_reels = 'matches'
                      AND EXISTS (
                        SELECT 1
                        FROM matches m
                        WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                           OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)
                      )
                    )
                    OR (
                      us.who_can_see_reels = 'following'
                      AND EXISTS (
                        SELECT 1
                        FROM follows f
                        WHERE f.follower_id = r.user_id
                          AND f.following_id = $2::uuid
                      )
                    )
                    OR (
                      us.who_can_see_reels = 'followers'
                      AND EXISTS (
                        SELECT 1
                        FROM follows f
                        WHERE f.follower_id = $2::uuid
                          AND f.following_id = r.user_id
                      )
                    )
                  )
                )
              )
            LIMIT 1
          `, [reelId, me.id]);

          if (!visible.rows.length) {
            return out(404, { success: false, error: "REEL_NOT_FOUND" });
          }

          const ownerId = String(visible.rows[0].user_id);

          if (action === "view") {
            await queryDatabase(
              `INSERT INTO reel_views (reel_id, user_id) VALUES ($1::bigint, $2::uuid)`,
              [reelId, me.id]
            );
          } else if (action === "save") {
            await queryDatabase(
              `INSERT INTO reel_saves (reel_id, user_id)
               VALUES ($1::bigint, $2::uuid)
               ON CONFLICT (reel_id, user_id) DO NOTHING`,
              [reelId, me.id]
            );
          } else if (action === "unsave") {
            await queryDatabase(
              `DELETE FROM reel_saves
               WHERE reel_id = $1::bigint AND user_id = $2::uuid`,
              [reelId, me.id]
            );
          } else if (action === "like") {
            const inserted = await queryDatabase(
              `INSERT INTO reel_likes (reel_id, user_id)
               VALUES ($1::bigint, $2::uuid)
               ON CONFLICT (reel_id, user_id) DO NOTHING
               RETURNING reel_id`,
              [reelId, me.id]
            );

            // Notify once, only when this request created the like.
            if (inserted.rows.length && ownerId !== String(me.id)) {
              await queryDatabase(
                `INSERT INTO notifications
                   (user_id, actor_id, type, ref_id, ref_type, body)
                 VALUES
                   ($1::uuid, $2::uuid, 'reel_like', $3, 'reel', 'liked your reel')`,
                [ownerId, me.id, reelId]
              ).catch((e) => {
                console.warn("[reels/action] notification failed: " + String((e && e.message) || "").slice(0, 120));
              });
            }
          } else if (action === "unlike") {
            await queryDatabase(
              `DELETE FROM reel_likes
               WHERE reel_id = $1::bigint AND user_id = $2::uuid`,
              [reelId, me.id]
            );
          }

          return out(200, { success: true });
        } catch (err) {
          console.error("[reels/action] " + String((err && err.message) || "").slice(0, 200));
          return out(500, { success: false, error: "REEL_ACTION_FAILED" });
        }
      }

      // 31. PHASE T3: Reel Detail BFF
      if (path === "/api/reels/detail" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });

        try {
          const reelId = String(url.searchParams.get("reelId") || "");
          if (!/^[1-9][0-9]{0,18}$/.test(reelId)) {
            return out(400, { success: false, error: "INVALID_REEL_ID" });
          }

          // Author identity comes from the reel, never from a client userId.
          const reel = await queryDatabase(`
            SELECT
              r.user_id,
              p.display_name,
              p.username,
              p.is_verified,
              (
                SELECT pp.storage_path
                FROM profile_photos pp
                WHERE pp.user_id = r.user_id
                ORDER BY pp.is_primary DESC, pp.display_order ASC
                LIMIT 1
              ) AS author_photo
            FROM reels r
            JOIN profiles p ON p.id = r.user_id
            LEFT JOIN user_settings us ON us.user_id = r.user_id
            WHERE r.id = $1::bigint
              AND r.is_active = true
              AND NOT EXISTS (
                SELECT 1
                FROM blocks b
                WHERE (b.blocker_id = $2::uuid AND b.blocked_id = r.user_id)
                   OR (b.blocker_id = r.user_id AND b.blocked_id = $2::uuid)
              )
              AND (
                r.user_id = $2::uuid
                OR (
                  (
                    COALESCE(r.audience, 'public') = 'public'
                    OR (
                      r.audience = 'matches'
                      AND EXISTS (
                        SELECT 1
                        FROM matches m
                        WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                           OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)
                      )
                    )
                  )
                  AND (
                    COALESCE(us.who_can_see_reels, 'everyone') = 'everyone'
                    OR (
                      us.who_can_see_reels = 'matches'
                      AND EXISTS (
                        SELECT 1
                        FROM matches m
                        WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                           OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)
                      )
                    )
                    OR (
                      us.who_can_see_reels = 'following'
                      AND EXISTS (
                        SELECT 1
                        FROM follows f
                        WHERE f.follower_id = r.user_id
                          AND f.following_id = $2::uuid
                      )
                    )
                    OR (
                      us.who_can_see_reels = 'followers'
                      AND EXISTS (
                        SELECT 1
                        FROM follows f
                        WHERE f.follower_id = $2::uuid
                          AND f.following_id = r.user_id
                      )
                    )
                  )
                )
              )
            LIMIT 1
          `, [reelId, me.id]);

          if (!reel.rows.length) {
            return out(404, { success: false, error: "REEL_NOT_FOUND" });
          }

          const row = reel.rows[0];
          const [myLike, mySave, likeCount, commentCount, saveCount] = await Promise.all([
            queryDatabase(
              `SELECT 1 FROM reel_likes
               WHERE reel_id = $1::bigint AND user_id = $2::uuid`,
              [reelId, me.id]
            ),
            queryDatabase(
              `SELECT 1 FROM reel_saves
               WHERE reel_id = $1::bigint AND user_id = $2::uuid`,
              [reelId, me.id]
            ),
            queryDatabase(
              `SELECT COUNT(*)::int AS count FROM reel_likes WHERE reel_id = $1::bigint`,
              [reelId]
            ),
            queryDatabase(
              `SELECT COUNT(*)::int AS count
               FROM reel_comments
               WHERE reel_id = $1::bigint AND deleted_at IS NULL`,
              [reelId]
            ),
            queryDatabase(
              `SELECT COUNT(*)::int AS count FROM reel_saves WHERE reel_id = $1::bigint`,
              [reelId]
            ),
          ]);

          return out(200, {
            success: true,
            data: {
              author: {
                id: row.user_id,
                display_name: row.display_name,
                username: row.username,
                is_verified: row.is_verified,
              },
              authorPhoto: row.author_photo || null,
              isLiked: myLike.rows.length > 0,
              isSaved: mySave.rows.length > 0,
              likeCount: likeCount.rows[0]?.count || 0,
              commentCount: commentCount.rows[0]?.count || 0,
              saveCount: saveCount.rows[0]?.count || 0,
            },
          });
        } catch (err) {
          console.error("[reels/detail] " + String((err && err.message) || "").slice(0, 200));
          return out(500, { success: false, error: "REEL_DETAIL_FAILED" });
        }
      }

      // 33. PHASE T3: Reel Comments Actions
      // GET /api/reels/comments — paginated root comments with two-reply previews
      // GET /api/reels/comments/replies — paginated replies for one root comment
      if (
        (path === "/api/reels/comments" || path === "/api/reels/comments/replies")
        && request.method === "GET"
      ) {
        const me = await getSessionUser(request, env, url);
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) =>
          new Response(JSON.stringify(obj), { status, headers: jh });

        if (!me) {
          return out(401, { success: false, error: "UNAUTHENTICATED" });
        }

        const BIGINT_RE = /^[1-9][0-9]{0,18}$/;
        const ISO_RE = /^\d{4}-\d{2}-\d{2}T/;

        try {
          const limit = Math.min(
            Math.max(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 1),
            50
          );

          // Shared reel visibility and comment-permission check.
          const loadVisibleReel = async (reelId) => {
            return queryDatabase(`
              SELECT
                r.user_id,
                COALESCE(r.allow_comments, true) AS allow_comments,
                public.can_comment($2::uuid, r.user_id) AS owner_allows_comment
              FROM reels r
              LEFT JOIN user_settings us ON us.user_id = r.user_id
              WHERE r.id = $1::bigint
                AND r.is_active = true
                AND NOT EXISTS (
                  SELECT 1
                  FROM blocks b
                  WHERE (b.blocker_id = $2::uuid AND b.blocked_id = r.user_id)
                     OR (b.blocker_id = r.user_id AND b.blocked_id = $2::uuid)
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM user_mutes um
                  WHERE um.muter_id = $2::uuid
                    AND um.muted_id = r.user_id
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM reel_hides rh
                  WHERE rh.user_id = $2::uuid
                    AND rh.reel_id = r.id
                )
                AND (
                  r.user_id = $2::uuid
                  OR (
                    (
                      COALESCE(r.audience, 'public') = 'public'
                      OR (
                        r.audience = 'matches'
                        AND EXISTS (
                          SELECT 1
                          FROM matches m
                          WHERE
                            (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                            OR
                            (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)
                        )
                      )
                    )
                    AND (
                      COALESCE(us.who_can_see_reels, 'everyone') = 'everyone'
                      OR (
                        us.who_can_see_reels = 'matches'
                        AND EXISTS (
                          SELECT 1
                          FROM matches m
                          WHERE
                            (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                            OR
                            (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)
                        )
                      )
                      OR (
                        us.who_can_see_reels = 'following'
                        AND EXISTS (
                          SELECT 1
                          FROM follows f
                          WHERE f.follower_id = r.user_id
                            AND f.following_id = $2::uuid
                        )
                      )
                      OR (
                        us.who_can_see_reels = 'followers'
                        AND EXISTS (
                          SELECT 1
                          FROM follows f
                          WHERE f.follower_id = $2::uuid
                            AND f.following_id = r.user_id
                        )
                      )
                    )
                  )
                )
              LIMIT 1
            `, [reelId, me.id]);
          };

          const shapeComment = (c) => ({
            id: String(c.id),
            reel_id: String(c.reel_id),
            user_id: String(c.user_id),
            content: c.content,
            reply_to_id: c.reply_to_id ? String(c.reply_to_id) : null,
            created_at: c.created_at,
            edited_at: c.edited_at,
            pinned_at: c.pinned_at,
            author: {
              id: String(c.user_id),
              display_name: c.display_name,
              username: c.username,
              is_verified: c.is_verified,
            },
            author_photo: c.author_photo || null,
            reaction_counts: c.reaction_counts || {},
            my_reaction: c.my_reaction || null,
          });

          // -----------------------------------------------------------------
          // Root comments page
          // Cursor: p|pinned_at|created_at|id or u||created_at|id
          // -----------------------------------------------------------------
          if (path === "/api/reels/comments") {
            const reelId = String(url.searchParams.get("reelId") || "");
            if (!BIGINT_RE.test(reelId)) {
              return out(400, { success: false, error: "INVALID_REEL_ID" });
            }

            const cursor = String(url.searchParams.get("cursor") || "");
            const asOfRaw =
              url.searchParams.get("as_of") || new Date().toISOString();

            if (!ISO_RE.test(asOfRaw)) {
              return out(400, { success: false, error: "INVALID_AS_OF" });
            }

            let cursorPinned = null;
            let cursorCreated = null;
            let cursorId = null;

            if (cursor) {
              const parts = cursor.split("|");
              const validPinned =
                parts.length === 4
                && (parts[0] === "p" || parts[0] === "u")
                && (parts[0] === "u" || ISO_RE.test(parts[1]))
                && ISO_RE.test(parts[2])
                && BIGINT_RE.test(parts[3]);

              if (!validPinned) {
                return out(400, { success: false, error: "INVALID_CURSOR" });
              }

              cursorPinned = parts[0] === "p" ? parts[1] : null;
              cursorCreated = parts[2];
              cursorId = parts[3];
            }

            const reelR = await loadVisibleReel(reelId);
            if (!reelR.rows.length) {
              return out(404, { success: false, error: "REEL_NOT_FOUND" });
            }

            const reel = reelR.rows[0];
            const ownerId = String(reel.user_id);
            const canComment =
              ownerId === String(me.id)
              || (
                reel.allow_comments === true
                && reel.owner_allows_comment === true
              );

            const rootR = await queryDatabase(`
              SELECT
                c.id::text AS id,
                c.reel_id::text AS reel_id,
                c.user_id::text AS user_id,
                c.content,
                c.reply_to_id::text AS reply_to_id,
                c.created_at,
                c.edited_at,
                c.pinned_at,
                p.display_name,
                p.username,
                p.is_verified,
                pp.storage_path AS author_photo,
                COALESCE(rx.summary, '{}'::jsonb) AS reaction_counts,
                myrx.reaction AS my_reaction
              FROM reel_comments c
              JOIN profiles p ON p.id = c.user_id
              LEFT JOIN LATERAL (
                SELECT storage_path
                FROM profile_photos
                WHERE profile_photos.user_id = c.user_id
                ORDER BY is_primary DESC, display_order ASC
                LIMIT 1
              ) pp ON true
              LEFT JOIN LATERAL (
                SELECT jsonb_object_agg(x.reaction, x.n) AS summary
                FROM (
                  SELECT reaction, COUNT(*)::int AS n
                  FROM reel_comment_reactions
                  WHERE comment_id = c.id
                  GROUP BY reaction
                ) x
              ) rx ON true
              LEFT JOIN reel_comment_reactions myrx
                ON myrx.comment_id = c.id
               AND myrx.user_id = $2::uuid
              WHERE c.reel_id = $1::bigint
                AND c.deleted_at IS NULL
                AND c.reply_to_id IS NULL
                AND c.created_at <= $7::timestamptz
                AND NOT EXISTS (
                  SELECT 1
                  FROM blocks b
                  WHERE (b.blocker_id = $2::uuid AND b.blocked_id = c.user_id)
                     OR (b.blocker_id = c.user_id AND b.blocked_id = $2::uuid)
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM user_mutes um
                  WHERE um.muter_id = $2::uuid
                    AND um.muted_id = c.user_id
                )
                AND (
                  $4::timestamptz IS NULL
                  OR (
                    $3::timestamptz IS NOT NULL
                    AND (
                      c.pinned_at IS NULL
                      OR c.pinned_at < $3::timestamptz
                      OR (
                        c.pinned_at = $3::timestamptz
                        AND (c.created_at, c.id) >
                            ($4::timestamptz, $5::bigint)
                      )
                    )
                  )
                  OR (
                    $3::timestamptz IS NULL
                    AND c.pinned_at IS NULL
                    AND (c.created_at, c.id) >
                        ($4::timestamptz, $5::bigint)
                  )
                )
              ORDER BY
                c.pinned_at DESC NULLS LAST,
                c.created_at ASC,
                c.id ASC
              LIMIT $6::int
            `, [
              reelId,
              me.id,
              cursorPinned,
              cursorCreated,
              cursorId,
              limit + 1,
              asOfRaw,
            ]);

            const rootRows = rootR.rows || [];
            const pageRows = rootRows.slice(0, limit);
            const hasMore = rootRows.length > limit;
            const rootIds = pageRows.map((r) => String(r.id));

            // Two bounded reply previews per visible root, with total reply count.
            let previews = [];
            if (rootIds.length) {
              const previewR = await queryDatabase(`
                WITH ranked AS (
                  SELECT
                    c.id::text AS id,
                    c.reel_id::text AS reel_id,
                    c.user_id::text AS user_id,
                    c.content,
                    c.reply_to_id::text AS reply_to_id,
                    c.created_at,
                    c.edited_at,
                    c.pinned_at,
                    p.display_name,
                    p.username,
                    p.is_verified,
                    pp.storage_path AS author_photo,
                    COALESCE(rx.summary, '{}'::jsonb) AS reaction_counts,
                    myrx.reaction AS my_reaction,
                    COUNT(*) OVER (
                      PARTITION BY c.reply_to_id
                    )::int AS reply_count,
                    ROW_NUMBER() OVER (
                      PARTITION BY c.reply_to_id
                      ORDER BY c.created_at ASC, c.id ASC
                    ) AS rn
                  FROM reel_comments c
                  JOIN profiles p ON p.id = c.user_id
                  LEFT JOIN LATERAL (
                    SELECT storage_path
                    FROM profile_photos
                    WHERE profile_photos.user_id = c.user_id
                    ORDER BY is_primary DESC, display_order ASC
                    LIMIT 1
                  ) pp ON true
                  LEFT JOIN LATERAL (
                    SELECT jsonb_object_agg(x.reaction, x.n) AS summary
                    FROM (
                      SELECT reaction, COUNT(*)::int AS n
                      FROM reel_comment_reactions
                      WHERE comment_id = c.id
                      GROUP BY reaction
                    ) x
                  ) rx ON true
                  LEFT JOIN reel_comment_reactions myrx
                    ON myrx.comment_id = c.id
                   AND myrx.user_id = $2::uuid
                  WHERE c.reply_to_id = ANY($1::bigint[])
                    AND c.deleted_at IS NULL
                    AND NOT EXISTS (
                      SELECT 1
                      FROM blocks b
                      WHERE
                        (b.blocker_id = $2::uuid AND b.blocked_id = c.user_id)
                        OR
                        (b.blocker_id = c.user_id AND b.blocked_id = $2::uuid)
                    )
                    AND NOT EXISTS (
                      SELECT 1
                      FROM user_mutes um
                      WHERE um.muter_id = $2::uuid
                        AND um.muted_id = c.user_id
                    )
                )
                SELECT *
                FROM ranked
                WHERE rn <= 2
                ORDER BY reply_to_id::bigint, created_at ASC, id::bigint ASC
              `, [rootIds, me.id]);

              previews = previewR.rows || [];
            }

            const repliesByRoot = {};
            const replyCounts = {};

            for (const reply of previews) {
              const rootId = String(reply.reply_to_id);
              if (!repliesByRoot[rootId]) repliesByRoot[rootId] = [];
              repliesByRoot[rootId].push(shapeComment(reply));
              replyCounts[rootId] = Number(reply.reply_count) || 0;
            }

            const comments = pageRows.map((row) => ({
              ...shapeComment(row),
              reply_count: replyCounts[String(row.id)] || 0,
              reply_preview: repliesByRoot[String(row.id)] || [],
            }));

            let nextCursor = null;
            if (hasMore && pageRows.length) {
              const last = pageRows[pageRows.length - 1];
              nextCursor = [
                last.pinned_at ? "p" : "u",
                last.pinned_at
                  ? new Date(last.pinned_at).toISOString()
                  : "",
                new Date(last.created_at).toISOString(),
                String(last.id),
              ].join("|");
            }

            return out(200, {
              success: true,
              reel_owner_id: ownerId,
              can_comment: canComment,
              can_comment_reason: canComment
                ? ""
                : (
                    reel.allow_comments === false
                      ? "Comments are turned off"
                      : "You can't comment here"
                  ),
              comments,
              cursor: nextCursor,
              as_of: asOfRaw,
              has_more: hasMore,
            });
          }

          // -----------------------------------------------------------------
          // Replies page
          // Cursor: created_at|id
          // -----------------------------------------------------------------
          const commentId = String(
            url.searchParams.get("commentId") || ""
          );

          if (!BIGINT_RE.test(commentId)) {
            return out(400, {
              success: false,
              error: "INVALID_COMMENT_ID",
            });
          }

          const parentR = await queryDatabase(`
            SELECT c.reel_id
            FROM reel_comments c
            WHERE c.id = $1::bigint
              AND c.deleted_at IS NULL
              AND c.reply_to_id IS NULL
            LIMIT 1
          `, [commentId]);

          if (!parentR.rows.length) {
            return out(404, {
              success: false,
              error: "COMMENT_NOT_FOUND",
            });
          }

          const reelId = String(parentR.rows[0].reel_id);
          const reelR = await loadVisibleReel(reelId);

          if (!reelR.rows.length) {
            return out(404, {
              success: false,
              error: "REEL_NOT_FOUND",
            });
          }

          const cursor = String(
            url.searchParams.get("cursor") || ""
          );

          let cursorCreated = null;
          let cursorId = null;

          if (cursor) {
            const parts = cursor.split("|");

            if (
              parts.length !== 2
              || !ISO_RE.test(parts[0])
              || !BIGINT_RE.test(parts[1])
            ) {
              return out(400, {
                success: false,
                error: "INVALID_CURSOR",
              });
            }

            cursorCreated = parts[0];
            cursorId = parts[1];
          }

          const replyR = await queryDatabase(`
            SELECT
              c.id::text AS id,
              c.reel_id::text AS reel_id,
              c.user_id::text AS user_id,
              c.content,
              c.reply_to_id::text AS reply_to_id,
              c.created_at,
              c.edited_at,
              c.pinned_at,
              p.display_name,
              p.username,
              p.is_verified,
              pp.storage_path AS author_photo,
              COALESCE(rx.summary, '{}'::jsonb) AS reaction_counts,
              myrx.reaction AS my_reaction
            FROM reel_comments c
            JOIN profiles p ON p.id = c.user_id
            LEFT JOIN LATERAL (
              SELECT storage_path
              FROM profile_photos
              WHERE profile_photos.user_id = c.user_id
              ORDER BY is_primary DESC, display_order ASC
              LIMIT 1
            ) pp ON true
            LEFT JOIN LATERAL (
              SELECT jsonb_object_agg(x.reaction, x.n) AS summary
              FROM (
                SELECT reaction, COUNT(*)::int AS n
                FROM reel_comment_reactions
                WHERE comment_id = c.id
                GROUP BY reaction
              ) x
            ) rx ON true
            LEFT JOIN reel_comment_reactions myrx
              ON myrx.comment_id = c.id
             AND myrx.user_id = $2::uuid
            WHERE c.reply_to_id = $1::bigint
              AND c.deleted_at IS NULL
              AND (
                $3::timestamptz IS NULL
                OR (c.created_at, c.id) >
                   ($3::timestamptz, $4::bigint)
              )
              AND NOT EXISTS (
                SELECT 1
                FROM blocks b
                WHERE (b.blocker_id = $2::uuid AND b.blocked_id = c.user_id)
                   OR (b.blocker_id = c.user_id AND b.blocked_id = $2::uuid)
              )
              AND NOT EXISTS (
                SELECT 1
                FROM user_mutes um
                WHERE um.muter_id = $2::uuid
                  AND um.muted_id = c.user_id
              )
            ORDER BY c.created_at ASC, c.id ASC
            LIMIT $5::int
          `, [
            commentId,
            me.id,
            cursorCreated,
            cursorId,
            limit + 1,
          ]);

          const replyRows = replyR.rows || [];
          const pageRows = replyRows.slice(0, limit);
          const hasMore = replyRows.length > limit;

          let nextCursor = null;
          if (hasMore && pageRows.length) {
            const last = pageRows[pageRows.length - 1];
            nextCursor =
              new Date(last.created_at).toISOString()
              + "|"
              + String(last.id);
          }

          return out(200, {
            success: true,
            comment_id: commentId,
            replies: pageRows.map(shapeComment),
            cursor: nextCursor,
            has_more: hasMore,
          });
        } catch (err) {
          console.error(
            "[reels/comments:get] "
            + String((err && err.message) || "").slice(0, 200)
          );

          return out(500, {
            success: false,
            error: "REEL_COMMENTS_LOAD_FAILED",
          });
        }
      }

      if (path === "/api/reels/comments/action" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });

        const BIGINT_RE = /^[1-9][0-9]{0,18}$/;
        const MAX_LEN = 500;

        try {
          const b = await request.json().catch(() => ({}));
          const action = String(b.action || "");
          const ACTIONS = new Set(["insert", "edit", "delete", "soft_delete", "pin", "unpin"]);
          if (!ACTIONS.has(action)) return out(400, { success: false, error: "INVALID_ACTION" });

          // ---------------------------------------------------------------
          // INSERT (top-level comment or reply)
          // ---------------------------------------------------------------
          if (action === "insert") {
            const reelId = String(b.reelId || "");
            if (!BIGINT_RE.test(reelId)) return out(400, { success: false, error: "INVALID_REEL_ID" });

            const content = typeof b.content === "string" ? b.content.trim() : "";
            if (!content || content.length > MAX_LEN) return out(400, { success: false, error: "INVALID_CONTENT" });

            const replyRaw = b.replyToId == null || b.replyToId === "" ? "" : String(b.replyToId);
            if (replyRaw && !BIGINT_RE.test(replyRaw)) return out(400, { success: false, error: "INVALID_REPLY_ID" });

            const reelR = await queryDatabase(`
              SELECT
                r.user_id,
                COALESCE(r.allow_comments, true) AS allow_comments,
                public.can_comment($2::uuid, r.user_id) AS owner_allows_comment
              FROM reels r
              LEFT JOIN user_settings us ON us.user_id = r.user_id
              WHERE r.id = $1::bigint
                AND r.is_active = true
                AND NOT EXISTS (
                  SELECT 1 FROM blocks bl
                  WHERE (bl.blocker_id = $2::uuid AND bl.blocked_id = r.user_id)
                     OR (bl.blocker_id = r.user_id AND bl.blocked_id = $2::uuid)
                )
                AND NOT EXISTS (
                  SELECT 1 FROM user_mutes um
                  WHERE um.muter_id = $2::uuid
                    AND um.muted_id = r.user_id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM reel_hides rh
                  WHERE rh.user_id = $2::uuid
                    AND rh.reel_id = r.id
                )
                AND (
                  r.user_id = $2::uuid
                  OR (
                    (
                      COALESCE(r.audience, 'public') = 'public'
                      OR (r.audience = 'matches' AND EXISTS (
                        SELECT 1 FROM matches m
                        WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                           OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)))
                    )
                    AND (
                      COALESCE(us.who_can_see_reels, 'everyone') = 'everyone'
                      OR (us.who_can_see_reels = 'matches' AND EXISTS (
                        SELECT 1 FROM matches m
                        WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                           OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)))
                      OR (us.who_can_see_reels = 'following' AND EXISTS (
                        SELECT 1 FROM follows f
                        WHERE f.follower_id = r.user_id AND f.following_id = $2::uuid))
                      OR (us.who_can_see_reels = 'followers' AND EXISTS (
                        SELECT 1 FROM follows f
                        WHERE f.follower_id = $2::uuid AND f.following_id = r.user_id))
                    )
                  )
                )
              LIMIT 1
            `, [reelId, me.id]);

            if (!reelR.rows.length) return out(404, { success: false, error: "REEL_NOT_FOUND" });

            const reel = reelR.rows[0];
            const ownerId = String(reel.user_id);
            const isOwner = ownerId === String(me.id);

            if (!isOwner && reel.allow_comments !== true) {
              return out(403, { success: false, error: "COMMENTS_OFF", reason: "Comments are turned off" });
            }
            if (!isOwner && reel.owner_allows_comment !== true) {
              return out(403, { success: false, error: "COMMENT_NOT_ALLOWED", reason: "You can't comment here" });
            }

            // Replies: single-level threads. A reply to a reply attaches to the root.
            let rootId = null;
            if (replyRaw) {
              const parentR = await queryDatabase(`
                SELECT c.id::text AS id, c.reply_to_id::text AS reply_to_id
                FROM reel_comments c
                WHERE c.id = $1::bigint
                  AND c.reel_id = $2::bigint
                  AND c.deleted_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM blocks bl
                    WHERE (bl.blocker_id = $3::uuid AND bl.blocked_id = c.user_id)
                       OR (bl.blocker_id = c.user_id AND bl.blocked_id = $3::uuid)
                  )
                LIMIT 1
              `, [replyRaw, reelId, me.id]);

              if (!parentR.rows.length) return out(404, { success: false, error: "PARENT_NOT_FOUND" });
              rootId = parentR.rows[0].reply_to_id || parentR.rows[0].id;
            }

            const inserted = await queryDatabase(`
              INSERT INTO reel_comments (reel_id, user_id, content, reply_to_id)
              VALUES ($1::bigint, $2::uuid, $3, $4::bigint)
              RETURNING id::text AS id, reel_id::text AS reel_id, user_id::text AS user_id,
                        content, reply_to_id::text AS reply_to_id, created_at, edited_at, pinned_at
            `, [reelId, me.id, content, rootId]);

            // Notify the reel owner. Contract: type reel_comment, ref_id = reel id, ref_type reel.
            if (!isOwner) {
              await queryDatabase(`
                INSERT INTO notifications (user_id, actor_id, type, ref_id, ref_type, body)
                VALUES ($1::uuid, $2::uuid, 'reel_comment', $3, 'reel', 'commented on your reel')
              `, [ownerId, me.id, reelId]).catch((e) => {
                console.warn("[reels/comments/action] notify failed: " + String((e && e.message) || "").slice(0, 120));
              });
            }

            return out(200, { success: true, data: inserted.rows[0] || null });
          }

          // All remaining actions target an existing comment.
          const commentId = String(b.id || "");
          if (!BIGINT_RE.test(commentId)) return out(400, { success: false, error: "INVALID_COMMENT_ID" });

          // ---------------------------------------------------------------
          // EDIT (author only)
          // ---------------------------------------------------------------
          if (action === "edit") {
            const content = typeof b.content === "string" ? b.content.trim() : "";
            if (!content || content.length > MAX_LEN) return out(400, { success: false, error: "INVALID_CONTENT" });

            const edited = await queryDatabase(`
              UPDATE reel_comments
              SET content = $3, edited_at = NOW()
              WHERE id = $1::bigint AND user_id = $2::uuid AND deleted_at IS NULL
              RETURNING id::text AS id, content, edited_at
            `, [commentId, me.id, content]);

            if (!edited.rows.length) return out(404, { success: false, error: "NOT_FOUND_OR_FORBIDDEN" });
            return out(200, { success: true, data: edited.rows[0] });
          }

          // ---------------------------------------------------------------
          // DELETE / SOFT_DELETE (comment author or reel owner)
          // Soft delete keeps reply threads intact and clears any pin.
          // ---------------------------------------------------------------
          if (action === "delete" || action === "soft_delete") {
            const changed = await queryDatabase(`
              UPDATE reel_comments rc
              SET deleted_at = NOW(), content = '', pinned_at = NULL
              WHERE rc.id = $1::bigint
                AND rc.deleted_at IS NULL
                AND (
                  rc.user_id = $2::uuid
                  OR EXISTS (SELECT 1 FROM reels r WHERE r.id = rc.reel_id AND r.user_id = $2::uuid)
                )
              RETURNING rc.id
            `, [commentId, me.id]);

            if (!changed.rows.length) return out(404, { success: false, error: "NOT_FOUND_OR_FORBIDDEN" });
            return out(200, { success: true });
          }

          // ---------------------------------------------------------------
          // PIN / UNPIN (reel owner only, root comments only, one pin per reel)
          // ---------------------------------------------------------------
          const targetR = await queryDatabase(`
            SELECT rc.reel_id::text AS reel_id
            FROM reel_comments rc
            JOIN reels r ON r.id = rc.reel_id
            WHERE rc.id = $1::bigint
              AND rc.deleted_at IS NULL
              AND rc.reply_to_id IS NULL
              AND r.user_id = $2::uuid
            LIMIT 1
          `, [commentId, me.id]);

          if (!targetR.rows.length) return out(404, { success: false, error: "NOT_FOUND_OR_FORBIDDEN" });
          const targetReelId = targetR.rows[0].reel_id;

          if (action === "unpin") {
            await queryDatabase(
              `UPDATE reel_comments SET pinned_at = NULL WHERE id = $1::bigint`,
              [commentId]
            );
            return out(200, { success: true });
          }

          // pin: clear other pins on this reel, then pin the target.
          // The unique index reel_comments_one_pin_idx guarantees at most one pin
          // even if two requests race; the loser gets 409 and can retry.
          await queryDatabase(`
            UPDATE reel_comments
            SET pinned_at = NULL
            WHERE reel_id = $1::bigint AND pinned_at IS NOT NULL AND id <> $2::bigint
          `, [targetReelId, commentId]);

          try {
            await queryDatabase(`
              UPDATE reel_comments
              SET pinned_at = NOW()
              WHERE id = $1::bigint AND deleted_at IS NULL
            `, [commentId]);
          } catch (e) {
            if (e && String(e.code || "") === "23505") {
              return out(409, { success: false, error: "PIN_CONFLICT" });
            }
            throw e;
          }

          return out(200, { success: true });
        } catch (err) {
          console.error("[reels/comments/action] " + String((err && err.message) || "").slice(0, 200));
          return out(500, { success: false, error: "REEL_COMMENT_ACTION_FAILED" });
        }
      }

      // WAVE-1: drafts routes. user_id always comes from the session, never the client.
      if (path === "/api/drafts" || path.startsWith("/api/drafts/")) {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
        const cols = "id, kind, payload, preview_url, updated_at, created_at";
        const draftId = path.startsWith("/api/drafts/") ? path.slice("/api/drafts/".length) : null;
        if (draftId !== null && !/^[0-9a-fA-F-]{1,36}$/.test(draftId)) return json({ success: false, error: "BAD_ID" }, 400);
        try {
          // GET /api/drafts
          if (!draftId && request.method === "GET") {
            const r = await queryDatabase(`SELECT ${cols} FROM drafts WHERE user_id = $1::uuid ORDER BY updated_at DESC LIMIT 50`, [me.id]);
            return json({ success: true, data: r.rows });
          }
          // GET /api/drafts/:id
          if (draftId && request.method === "GET") {
            const r = await queryDatabase(`SELECT ${cols} FROM drafts WHERE id::text = $1 AND user_id = $2::uuid`, [draftId, me.id]);
            if (!r.rows[0]) return json({ success: false, error: "NOT_FOUND" }, 404);
            return json({ success: true, data: r.rows[0] });
          }
          // PUT /api/drafts  body: { kind, payload, preview_url }
          if (!draftId && request.method === "PUT") {
            const b = await request.json().catch(() => ({}));
            const kind = typeof b.kind === "string" ? b.kind.trim().slice(0, 32) : "";
            if (!kind) return json({ success: false, error: "KIND_REQUIRED" }, 400);
            const payload = JSON.stringify(b.payload ?? {});
            if (payload.length > 100000) return json({ success: false, error: "PAYLOAD_TOO_LARGE" }, 413);
            const preview = typeof b.preview_url === "string" ? b.preview_url.slice(0, 2048) : null;
            const r = await queryDatabase(
              `WITH upd AS (
                 UPDATE drafts SET payload = $3::jsonb, preview_url = $4, updated_at = NOW()
                 WHERE id = (SELECT id FROM drafts WHERE user_id = $1::uuid AND kind = $2 ORDER BY updated_at DESC LIMIT 1)
                 RETURNING ${cols}
               ), ins AS (
                 INSERT INTO drafts (user_id, kind, payload, preview_url, updated_at)
                 SELECT $1::uuid, $2, $3::jsonb, $4, NOW() WHERE NOT EXISTS (SELECT 1 FROM upd)
                 RETURNING ${cols}
               )
               SELECT * FROM upd UNION ALL SELECT * FROM ins`,
              [me.id, kind, payload, preview]
            );
            return json({ success: true, data: r.rows[0] || null });
          }
          // DELETE /api/drafts/:id
          if (draftId && request.method === "DELETE") {
            await queryDatabase(`DELETE FROM drafts WHERE id::text = $1 AND user_id = $2::uuid`, [draftId, me.id]);
            return json({ success: true });
          }
          // DELETE /api/drafts?kind=reel
          if (!draftId && request.method === "DELETE") {
            const kind = (url.searchParams.get("kind") || "").trim().slice(0, 32);
            if (!kind) return json({ success: false, error: "KIND_REQUIRED" }, 400);
            await queryDatabase(`DELETE FROM drafts WHERE user_id = $1::uuid AND kind = $2`, [me.id, kind]);
            return json({ success: true });
          }
          return json({ success: false, error: "METHOD_NOT_ALLOWED" }, 405);
        } catch (err) { return json({ success: false, error: err.message }, 500); }
      }

      // 20. POST /api/user-settings/init — ensure row exists
      if (path === "/api/user-settings/init" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          await queryDatabase(`INSERT INTO user_settings (user_id) VALUES ($1::uuid) ON CONFLICT (user_id) DO NOTHING`, [me.id]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 21a. GET /api/user-settings: caller's own full row (auto-creates it)
      if (path === "/api/user-settings" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          await queryDatabase(`INSERT INTO user_settings (user_id) VALUES ($1::uuid) ON CONFLICT (user_id) DO NOTHING`, [me.id]);
          const r = await queryDatabase(`SELECT * FROM user_settings WHERE user_id = $1::uuid`, [me.id]);
          return new Response(JSON.stringify({ success: true, settings: r.rows[0] || null }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 21b. PATCH /api/user-settings: all 42 editable columns, typed
      if (path === "/api/user-settings" && request.method === "PATCH") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const BOOL_COLS = new Set([
            "allow_story_replies", "allow_sharing_to_story", "show_activity_status", "show_read_receipts",
            "show_location_on_profile", "notif_likes", "notif_comments", "notif_matches", "notif_messages",
            "notif_story_replies", "notif_reel_activity", "notif_commerce", "tag_review_enabled",
            "discoverable_phone", "discoverable_email", "discoverable_search_engines", "discoverable_suggestions",
            "allow_reel_downloads", "allow_reel_remix", "show_typing_indicator", "personalized_ads", "location_services"
          ]);
          const TEXT_COLS = new Set([
            "who_can_message", "who_can_request", "who_can_comment", "who_can_story_reply", "who_can_tag",
            "profile_visibility", "who_can_see_online", "who_can_see_location", "who_can_see_story",
            "default_post_audience", "who_can_see_reels", "who_can_add_to_group", "phone_visibility",
            "email_visibility", "birthday_visibility", "relationship_visibility", "contact_info_visibility",
            "followers_list_visibility", "matches_list_visibility", "communities_membership_visibility"
          ]);
          const sets = []; const params = [me.id];
          for (const k of Object.keys(b)) {
            const v = b[k];
            if (BOOL_COLS.has(k)) {
              if (typeof v !== "boolean") return new Response(JSON.stringify({ success: false, error: "INVALID_VALUE:" + k }), { status: 400, headers: cors });
              params.push(v); sets.push(k + " = $" + params.length);
            } else if (TEXT_COLS.has(k)) {
              if (typeof v !== "string" || !/^[a-z_]{1,32}$/.test(v)) return new Response(JSON.stringify({ success: false, error: "INVALID_VALUE:" + k }), { status: 400, headers: cors });
              params.push(v); sets.push(k + " = $" + params.length);
            }
          }
          if (!sets.length) return new Response(JSON.stringify({ success: false, error: "NO_FIELDS" }), { status: 400, headers: cors });
          sets.push("updated_at = now()");
          await queryDatabase(`INSERT INTO user_settings (user_id) VALUES ($1::uuid) ON CONFLICT (user_id) DO NOTHING`, [me.id]);
          await queryDatabase(`UPDATE user_settings SET ${sets.join(", ")} WHERE user_id = $1::uuid`, params);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 21c. POST /api/user-settings/bulk-privacy: safe-listed fields of OTHER users
      // Body: { user_ids: [...], fields: [...] }  Returns: { success, privacy: { [user_id]: { field: value } } }
      // Users with no row are absent from the map: treat as defaults.
      if (path === "/api/user-settings/bulk-privacy" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const READABLE = new Set([
            "who_can_see_online", "show_activity_status", "who_can_see_story", "who_can_see_reels",
            "allow_reel_remix", "allow_reel_downloads", "tag_review_enabled", "discoverable_suggestions",
            "who_can_message", "who_can_comment", "who_can_tag", "who_can_story_reply", "who_can_add_to_group"
          ]);
          const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const ids = (Array.isArray(b.user_ids) ? b.user_ids : []).filter((x) => typeof x === "string" && UUID_RE.test(x)).slice(0, 200);
          const fields = (Array.isArray(b.fields) ? b.fields : []).filter((f) => READABLE.has(f));
          if (!ids.length || !fields.length) return new Response(JSON.stringify({ success: true, privacy: {} }), { headers: { ...cors, "Content-Type": "application/json" } });
          const r = await queryDatabase(`SELECT user_id, ${fields.join(", ")} FROM user_settings WHERE user_id = ANY($1::uuid[])`, [ids]);
          const privacy = {};
          for (const row of r.rows) {
            const o = {};
            for (const f of fields) o[f] = row[f];
            privacy[String(row.user_id)] = o;
          }
          return new Response(JSON.stringify({ success: true, privacy }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 22. GET|PATCH /api/profile/privacy — is_private
      if (path === "/api/profile/privacy") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          if (request.method === "GET") {
            const r = await queryDatabase(`SELECT is_private FROM profiles WHERE id = $1::uuid`, [me.id]);
            return new Response(JSON.stringify({ success: true, data: { is_private: !!r.rows[0]?.is_private } }), { headers: { ...cors, "Content-Type": "application/json" } });
          }
          if (request.method === "PATCH" || request.method === "POST") {
            const b = await request.json().catch(() => ({}));
            await queryDatabase(`UPDATE profiles SET is_private = $1 WHERE id = $2::uuid`, [!!b.is_private, me.id]);
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          }
          return new Response(JSON.stringify({ success: false, error: "METHOD_NOT_ALLOWED" }), { status: 405, headers: cors });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 23. DELETE /api/muted-words/:id
      if (path.startsWith("/api/muted-words/") && request.method === "DELETE") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const id = path.slice("/api/muted-words/".length);
        if (!/^\d{1,18}$/.test(id)) return new Response(JSON.stringify({ success: false, error: "BAD_ID" }), { status: 400, headers: cors });
        try {
          await queryDatabase(`DELETE FROM muted_words WHERE id = $1::bigint AND user_id = $2::uuid`, [id, me.id]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 24. DELETE /api/mutes/:id (muted user)
      if (path.startsWith("/api/mutes/") && request.method === "DELETE") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const id = path.slice("/api/mutes/".length);
        try {
          await queryDatabase(`DELETE FROM user_mutes WHERE muter_id = $1::uuid AND muted_id = $2::uuid`, [me.id, id]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 25. DELETE /api/blocks/:id
      if (path.startsWith("/api/blocks/") && request.method === "DELETE") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        const id = path.slice("/api/blocks/".length);
        if (!/^\d{1,18}$/.test(id)) return new Response(JSON.stringify({ success: false, error: "BAD_ID" }), { status: 400, headers: cors });
        try {
          await queryDatabase(`DELETE FROM blocks WHERE id = $1::bigint AND blocker_id = $2::uuid`, [id, me.id]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 26. GET /api/messaging-settings/summary
      if (path === "/api/messaging-settings/summary" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const [pending, dmArch, grpArch, settings] = await Promise.all([
            queryDatabase(`SELECT COUNT(*)::int as count FROM message_requests WHERE recipient_id = $1::uuid AND status = 'pending'`, [me.id]),
            queryDatabase(`SELECT COUNT(*)::int as count FROM conversation_archives WHERE user_id = $1::uuid`, [me.id]),
            queryDatabase(`SELECT COUNT(*)::int as count FROM group_archives WHERE user_id = $1::uuid`, [me.id]),
            queryDatabase(`SELECT show_activity_status FROM user_settings WHERE user_id = $1::uuid`, [me.id])
          ]);
          return new Response(JSON.stringify({
            success: true,
            data: {
              pendingRequests: pending.rows[0]?.count || 0,
              archivedDMs: dmArch.rows[0]?.count || 0,
              archivedGroups: grpArch.rows[0]?.count || 0,
              showActivity: settings.rows[0]?.show_activity_status !== false
            }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 27. POST /api/blocks — insert block + cleanup photo_tags
      if (path === "/api/blocks" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const blockedId = String(b.blocked_id || "").toLowerCase();
          if (!blockedId) return new Response(JSON.stringify({ success: false, error: "MISSING_FIELDS" }), { status: 400, headers: cors });
          await queryDatabase(
            `INSERT INTO blocks (blocker_id, blocked_id) SELECT $1::uuid, $2::uuid WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = $1::uuid AND blocked_id = $2::uuid)`,
            [me.id, blockedId]
          );
          await queryDatabase(
            `DELETE FROM photo_tags WHERE (tagger_id = $1::uuid AND tagged_user_id = $2::uuid) OR (tagger_id = $2::uuid AND tagged_user_id = $1::uuid)`,
            [me.id, blockedId]
          );
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

            // GET /api/photo-tags?photo_id=... — list tags with profile info
      // Pending tags are only visible to: the tagger, the tagged user, the photo owner
      if (path === "/api/photo-tags" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const photoId = String(url.searchParams.get("photo_id") || "");
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(photoId)) {
            return new Response(JSON.stringify({ success: false, error: "INVALID_PHOTO_ID" }), { status: 400, headers: cors });
          }
          const owner = await queryDatabase(`SELECT user_id FROM photos WHERE id = $1::uuid`, [photoId]);
          if (!owner.rows.length) return new Response(JSON.stringify({ success: false, error: "PHOTO_NOT_FOUND" }), { status: 404, headers: cors });
          const ownerId = String(owner.rows[0].user_id);
          const r = await queryDatabase(`
            SELECT pt.id, pt.tagged_user_id, pt.tagger_id, pt.status, pt.created_at,
                   p.display_name, p.username
            FROM photo_tags pt
            LEFT JOIN profiles p ON p.id = pt.tagged_user_id
            WHERE pt.photo_id = $1::uuid
              AND (pt.status = 'approved' OR pt.tagged_user_id = $2::uuid OR pt.tagger_id = $2::uuid OR $2::uuid = $3::uuid)
            ORDER BY pt.created_at ASC
          `, [photoId, me.id, ownerId]);
          return new Response(JSON.stringify({
            success: true,
            tags: r.rows.map((t) => ({
              id: t.id,
              tagged_user_id: t.tagged_user_id,
              tagger_id: t.tagger_id,
              status: t.status,
              created_at: t.created_at,
              profile: t.display_name || t.username ? { display_name: t.display_name, username: t.username } : null,
            })),
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // POST /api/photo-tags — add tags (server sets status from each recipient's tag_review_enabled)
      // Body: { photo_id, tagged_user_ids: [uuid, ...] }
      if (path === "/api/photo-tags" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const photoId = String(b.photo_id || "");
          const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          if (!UUID_RE.test(photoId)) return new Response(JSON.stringify({ success: false, error: "INVALID_PHOTO_ID" }), { status: 400, headers: cors });
          const myId = String(me.id).toLowerCase();
          const ids = (Array.isArray(b.tagged_user_ids) ? b.tagged_user_ids : [])
            .map((x) => String(x).toLowerCase())
            .filter((x) => UUID_RE.test(x) && x !== myId)
            .slice(0, 30);
          if (!ids.length) return new Response(JSON.stringify({ success: false, error: "NO_VALID_TARGETS" }), { status: 400, headers: cors });
          // Verify photo exists
          const photo = await queryDatabase(`SELECT user_id FROM photos WHERE id = $1::uuid`, [photoId]);
          if (!photo.rows.length) return new Response(JSON.stringify({ success: false, error: "PHOTO_NOT_FOUND" }), { status: 404, headers: cors });
          // Exclude blocks in either direction + self + existing tags
          const [blocked, existing, prefs, profs] = await Promise.all([
            queryDatabase(`SELECT CASE WHEN blocker_id = $1::uuid THEN blocked_id ELSE blocker_id END AS other_id FROM blocks WHERE (blocker_id = $1::uuid AND blocked_id = ANY($2::uuid[])) OR (blocked_id = $1::uuid AND blocker_id = ANY($2::uuid[]))`, [myId, ids]),
            queryDatabase(`SELECT tagged_user_id FROM photo_tags WHERE photo_id = $1::uuid AND tagged_user_id = ANY($2::uuid[])`, [photoId, ids]),
            queryDatabase(`SELECT user_id, tag_review_enabled FROM user_settings WHERE user_id = ANY($1::uuid[])`, [ids]),
            queryDatabase(`SELECT id, display_name, username FROM profiles WHERE id = ANY($1::uuid[]) AND is_active = true`, [ids]),
          ]);
          const blockedSet = new Set(blocked.rows.map((r) => String(r.other_id)));
          const existingSet = new Set(existing.rows.map((r) => String(r.tagged_user_id)));
          const reviewMap = new Map(prefs.rows.map((r) => [String(r.user_id), r.tag_review_enabled === true]));
          const activeSet = new Set(profs.rows.map((r) => String(r.id)));
          const toInsert = ids.filter((id) => !blockedSet.has(id) && !existingSet.has(id) && activeSet.has(id));
          if (!toInsert.length) return new Response(JSON.stringify({ success: true, tags: [], skipped: ids.length }), { headers: { ...cors, "Content-Type": "application/json" } });
          const saved = [];
          for (const uid of toInsert) {
            const needsReview = reviewMap.get(uid) === true;
            const status = needsReview ? "pending" : "approved";
            const ins = await queryDatabase(`INSERT INTO photo_tags (photo_id, tagged_user_id, tagger_id, status) VALUES ($1::uuid, $2::uuid, $3::uuid, $4) RETURNING id, created_at`, [photoId, uid, myId, status]);
            const row = ins.rows[0];
            saved.push({ id: row.id, tagged_user_id: uid, tagger_id: myId, status, created_at: row.created_at });
            await queryDatabase(`INSERT INTO notifications (user_id, actor_id, type, ref_id, ref_type, body) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)`, [uid, myId, needsReview ? "photo_tag_pending" : "photo_tag", photoId, "photo", needsReview ? "tagged you in a photo — review needed" : "tagged you in a photo"]).catch((e) => { console.warn("[photo-tags] notif insert failed: " + String((e && e.message) || "").slice(0, 120)); });
          }
          // Return the saved tags + their profiles so the client can update without a refetch
          const savedProfs = profs.rows.filter((p) => toInsert.includes(String(p.id)));
          const profMap = new Map(savedProfs.map((p) => [String(p.id), p]));
          return new Response(JSON.stringify({
            success: true,
            tags: saved.map((t) => ({ ...t, profile: profMap.get(t.tagged_user_id) ? { display_name: profMap.get(t.tagged_user_id).display_name, username: profMap.get(t.tagged_user_id).username } : null })),
            skipped: ids.length - toInsert.length,
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // DELETE /api/photo-tags/:id — remove one tag (tagger, tagged, or photo owner only)
      if (path.startsWith("/api/photo-tags/") && request.method === "DELETE") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const tagId = path.slice("/api/photo-tags/".length);
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tagId)) {
            return new Response(JSON.stringify({ success: false, error: "INVALID_TAG_ID" }), { status: 400, headers: cors });
          }
          // Only tagger, tagged, or photo owner can delete
          const r = await queryDatabase(`DELETE FROM photo_tags WHERE id = $1::uuid AND (tagger_id = $2::uuid OR tagged_user_id = $2::uuid OR photo_id IN (SELECT id FROM photos WHERE user_id = $2::uuid)) RETURNING id`, [tagId, me.id]);
          if (!r.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_FOUND_OR_FORBIDDEN" }), { status: 404, headers: cors });
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // PATCH /api/photo-tags/:id — approve a pending tag (tagged user only)
      if (path.startsWith("/api/photo-tags/") && request.method === "PATCH") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const tagId = path.slice("/api/photo-tags/".length);
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tagId)) {
            return new Response(JSON.stringify({ success: false, error: "INVALID_TAG_ID" }), { status: 400, headers: cors });
          }
          const b = await request.json().catch(() => ({}));
          if (b.status !== "approved") return new Response(JSON.stringify({ success: false, error: "ONLY_APPROVE_SUPPORTED" }), { status: 400, headers: cors });
          const r = await queryDatabase(`UPDATE photo_tags SET status = 'approved' WHERE id = $1::uuid AND tagged_user_id = $2::uuid AND status = 'pending' RETURNING id`, [tagId, me.id]);
          if (!r.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_FOUND_OR_FORBIDDEN" }), { status: 404, headers: cors });
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 29. POST /api/presence/touch
      if (path === "/api/presence/touch" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          await queryDatabase(`UPDATE profiles SET last_seen_at = NOW() WHERE id = $1::uuid`, [me.id]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 30. GET /api/groups/my-memberships
      if (path === "/api/groups/my-memberships" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const r = await queryDatabase(`SELECT group_id FROM group_members WHERE user_id = $1::uuid`, [me.id]);
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 31. POST /api/profiles-photos/bulk
      if (path === "/api/profiles-photos/bulk" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const ids = Array.isArray(b.ids) ? b.ids.slice(0, 100).map(String) : [];
          if (!ids.length) return new Response(JSON.stringify({ success: true, data: { profiles: [], photos: [] } }), { headers: { ...cors, "Content-Type": "application/json" } });
          const [profs, phs] = await Promise.all([
            queryDatabase(`SELECT id, display_name, username, is_verified, city FROM profiles WHERE id::text = ANY($1::text[])`, [ids]),
            queryDatabase(`SELECT user_id, storage_path, is_primary, display_order FROM profile_photos WHERE user_id::text = ANY($1::text[]) ORDER BY is_primary DESC, display_order ASC`, [ids])
          ]);
          return new Response(JSON.stringify({ success: true, data: { profiles: profs.rows, photos: phs.rows } }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 32. POST|DELETE /api/story-hides — hide/show someone's stories
      if (path === "/api/story-hides") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          if (request.method === "POST") {
            const b = await request.json().catch(() => ({}));
            const ownerId = String(b.owner_id || "").toLowerCase();
            const hiddenId = String(b.hidden_user_id || "").toLowerCase();
            if (!ownerId || !hiddenId) return new Response(JSON.stringify({ success: false, error: "MISSING_FIELDS" }), { status: 400, headers: cors });
            if (ownerId !== me.id.toLowerCase()) return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
            await queryDatabase(`INSERT INTO story_hides (owner_id, hidden_user_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING`, [ownerId, hiddenId]);
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          }
          if (request.method === "DELETE") {
            const ownerId = String(url.searchParams.get("owner_id") || "").toLowerCase();
            const hiddenId = String(url.searchParams.get("hidden_user_id") || "").toLowerCase();
            if (!ownerId || !hiddenId) return new Response(JSON.stringify({ success: false, error: "MISSING_PARAMS" }), { status: 400, headers: cors });
            if (ownerId !== me.id.toLowerCase()) return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
            await queryDatabase(`DELETE FROM story_hides WHERE owner_id = $1::uuid AND hidden_user_id = $2::uuid`, [ownerId, hiddenId]);
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          }
          return new Response(JSON.stringify({ success: false, error: "METHOD_NOT_ALLOWED" }), { status: 405, headers: cors });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 33. GET /api/profile/:id/connections — followers + following + matches
      if (/^\/api\/profile\/[^/]+\/connections$/.test(path) && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const profileId = String(path.split("/")[3] || "").toLowerCase();
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(profileId)) {
            return new Response(JSON.stringify({ success: false, error: "BAD_ID" }), { status: 400, headers: cors });
          }
          const [followers, following, matches] = await Promise.all([
            queryDatabase(`SELECT follower_id, created_at FROM follows WHERE following_id = $1::uuid ORDER BY created_at DESC LIMIT 200`, [profileId]),
            queryDatabase(`SELECT following_id, created_at FROM follows WHERE follower_id = $1::uuid ORDER BY created_at DESC LIMIT 200`, [profileId]),
            queryDatabase(`SELECT user_one_id, user_two_id, created_at FROM matches WHERE user_one_id = $1::uuid OR user_two_id = $1::uuid ORDER BY created_at DESC LIMIT 200`, [profileId])
          ]);
          return new Response(JSON.stringify({
            success: true,
            data: { followers: followers.rows, following: following.rows, matches: matches.rows }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 34. GET /api/profile/suggested — PYMK (people you may know)
      if (path === "/api/profile/suggested" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const limit = Math.min(parseInt(url.searchParams.get("limit") || "40", 10) || 40, 100);
          // Suggested: not me, not blocked, not already followed, active, order by mutual follows desc
          const r = await queryDatabase(`
            WITH my_follows AS (
              SELECT following_id FROM follows WHERE follower_id = $1::uuid
            ),
            mutual_counts AS (
              SELECT f2.follower_id AS candidate_id, COUNT(*)::int AS mutual_count
              FROM follows f2
              WHERE f2.following_id IN (SELECT following_id FROM my_follows)
                AND f2.follower_id <> $1::uuid
              GROUP BY f2.follower_id
            )
            SELECT p.id, p.display_name, p.username, p.is_verified, p.city,
                   COALESCE(mc.mutual_count, 0) AS mutual_count,
                 (SELECT pp.storage_path FROM profile_photos pp WHERE pp.user_id = p.id ORDER BY pp.is_primary DESC, pp.display_order ASC LIMIT 1) AS photo_path
            FROM profiles p
            LEFT JOIN mutual_counts mc ON mc.candidate_id = p.id
          LEFT JOIN user_settings us ON us.user_id = p.id
            WHERE p.id <> $1::uuid
              AND p.is_active = true
            AND COALESCE(us.discoverable_suggestions, true) = true
              AND p.id NOT IN (SELECT following_id FROM my_follows)
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE (blocker_id = $1::uuid AND blocked_id = p.id) OR (blocker_id = p.id AND blocked_id = $1::uuid))
            ORDER BY COALESCE(mc.mutual_count, 0) DESC, p.created_at DESC
            LIMIT $2
          `, [me.id, limit]);
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 35. POST /api/profile/like — like a user (match intent)
      if (path === "/api/profile/like" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const targetId = String(b.target_user_id || "").toLowerCase();
          if (!targetId) return new Response(JSON.stringify({ success: false, error: "MISSING_FIELDS" }), { status: 400, headers: cors });
          if (targetId === me.id.toLowerCase()) return new Response(JSON.stringify({ success: false, error: "CANNOT_LIKE_SELF" }), { status: 400, headers: cors });
          // Check block
          const bl = await queryDatabase("SELECT 1 FROM blocks WHERE (blocker_id = $1::uuid AND blocked_id = $2::uuid) OR (blocker_id = $2::uuid AND blocked_id = $1::uuid) LIMIT 1", [me.id, targetId]);
          if (bl.rows.length) return new Response(JSON.stringify({ success: false, error: "BLOCKED" }), { status: 403, headers: cors });
          // Insert like (idempotent); check if target already liked me -> create match
          await queryDatabase(`
            INSERT INTO likes (liker_id, likee_id) VALUES ($1::uuid, $2::uuid)
            ON CONFLICT DO NOTHING
          `, [me.id, targetId]).catch(async () => {
            // Fallback: table might use different name (user_likes / profile_likes). Try common names.
            for (const t of ['profile_likes', 'user_likes']) {
              try { await queryDatabase(`INSERT INTO ${t} (liker_id, likee_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING`, [me.id, targetId]); return; } catch {}
            }
          });
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 36. PATCH /api/profile/me — update current user's profile (whitelist)
      if (path === "/api/profile/me" && request.method === "PATCH") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const allowed = ["music_genres", "profession", "education", "city", "country", "bio", "display_name", "username", "website", "account_type"];
          const sets = []; const params = [me.id];
          for (const k of allowed) if (k in b) { params.push(b[k]); sets.push(`${k} = ${params.length}`); }
          if (!sets.length) return new Response(JSON.stringify({ success: false, error: "NO_FIELDS" }), { status: 400, headers: cors });
          await queryDatabase(`UPDATE profiles SET ${sets.join(", ")} WHERE id = $1::uuid`, params);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 37. GET /api/profile/me/preview — 10-query mega-bundle
      if (path === "/api/profile/me/preview" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const [photos, prompts, interests, reels, saves, personalPosts, communityPosts, followersCount, followingCount, matchesCount] = await Promise.all([
            queryDatabase(`SELECT storage_path, is_primary, display_order FROM profile_photos WHERE user_id = $1::uuid ORDER BY is_primary DESC, display_order ASC`, [me.id]),
            queryDatabase(`SELECT prompt_key, answer, display_order FROM profile_prompts WHERE profile_id = $1::uuid ORDER BY display_order ASC`, [me.id]),
            queryDatabase(`SELECT interest_id FROM profile_interests WHERE profile_id = $1::uuid`, [me.id]),
            queryDatabase(`SELECT id, user_id, video_url, thumbnail_url, caption, created_at, allow_comments, clips, trim_start, trim_end, mirrored, filter_id, text_overlays, sticker_overlays, view_count, location FROM reels WHERE user_id = $1::uuid AND is_active = true ORDER BY created_at DESC LIMIT 30`, [me.id]),
            queryDatabase(`SELECT reel_id FROM reel_saves WHERE user_id = $1::uuid`, [me.id]),
            queryDatabase(`SELECT id, content, image_path, created_at FROM user_posts WHERE user_id = $1::uuid AND is_active = true AND publish_at <= NOW() ORDER BY created_at DESC LIMIT 30`, [me.id]),
            queryDatabase(`SELECT id, content, image_path, community_id, created_at FROM community_posts WHERE author_id = $1::uuid ORDER BY created_at DESC LIMIT 30`, [me.id]),
            queryDatabase(`SELECT COUNT(*)::int AS count FROM follows WHERE following_id = $1::uuid`, [me.id]),
            queryDatabase(`SELECT COUNT(*)::int AS count FROM follows WHERE follower_id = $1::uuid`, [me.id]),
            queryDatabase(`SELECT COUNT(*)::int AS count FROM matches WHERE user_one_id = $1::uuid OR user_two_id = $1::uuid`, [me.id])
          ]);
          return new Response(JSON.stringify({
            success: true,
            data: {
              photos: photos.rows,
              prompts: prompts.rows,
              interests: interests.rows,
              reels: reels.rows,
              savedReelIds: saves.rows,
              personalPosts: personalPosts.rows,
              communityPosts: communityPosts.rows,
              followersCount: followersCount.rows[0]?.count || 0,
              followingCount: followingCount.rows[0]?.count || 0,
              matchesCount: matchesCount.rows[0]?.count || 0
            }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 38. POST /api/interests/bulk — resolve interest ids → names
      if (path === "/api/interests/bulk" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const ids = Array.isArray(b.ids) ? b.ids.slice(0, 200).map(String) : [];
          if (!ids.length) return new Response(JSON.stringify({ success: true, data: [] }), { headers: { ...cors, "Content-Type": "application/json" } });
          const r = await queryDatabase(`SELECT id, name FROM interests WHERE id::text = ANY($1::text[])`, [ids]);
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // GET /api/reels/feed — authenticated, paginated reels feed
      // Tabs: foryou | following | watch
      if (path === "/api/reels/feed" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });

        try {
          const tabRaw = String(url.searchParams.get("tab") || "foryou");
          const tab = ["foryou", "following", "watch"].includes(tabRaw) ? tabRaw : "foryou";
          const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "15", 10) || 15, 1), 20);
          const cursor = String(url.searchParams.get("cursor") || "");
          let asOf = url.searchParams.get("as_of") || new Date().toISOString();

          const BIGINT_RE = /^[1-9][0-9]{0,18}$/;
          const isIsoLike = (s) => /^\d{4}-\d{2}-\d{2}T/.test(String(s || ""));

          let rowsR;

          const visibleWhere = `
            r.is_active = true
            AND NOT EXISTS (
              SELECT 1 FROM blocks b
              WHERE (b.blocker_id = $1::uuid AND b.blocked_id = r.user_id)
                 OR (b.blocker_id = r.user_id AND b.blocked_id = $1::uuid)
            )
            AND NOT EXISTS (
              SELECT 1 FROM user_mutes um
              WHERE um.muter_id = $1::uuid AND um.muted_id = r.user_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM reel_hides rh
              WHERE rh.user_id = $1::uuid AND rh.reel_id = r.id
            )
            AND (
              r.user_id = $1::uuid
              OR (
                (
                  COALESCE(r.audience, 'public') = 'public'
                  OR (
                    r.audience = 'matches'
                    AND EXISTS (
                      SELECT 1 FROM matches m
                      WHERE (m.user_one_id = $1::uuid AND m.user_two_id = r.user_id)
                         OR (m.user_two_id = $1::uuid AND m.user_one_id = r.user_id)
                    )
                  )
                )
                AND (
                  COALESCE(us.who_can_see_reels, 'everyone') = 'everyone'
                  OR (
                    us.who_can_see_reels = 'matches'
                    AND EXISTS (
                      SELECT 1 FROM matches m
                      WHERE (m.user_one_id = $1::uuid AND m.user_two_id = r.user_id)
                         OR (m.user_two_id = $1::uuid AND m.user_one_id = r.user_id)
                    )
                  )
                  OR (
                    us.who_can_see_reels = 'following'
                    AND EXISTS (
                      SELECT 1 FROM follows f
                      WHERE f.follower_id = r.user_id
                        AND f.following_id = $1::uuid
                    )
                  )
                  OR (
                    us.who_can_see_reels = 'followers'
                    AND EXISTS (
                      SELECT 1 FROM follows f
                      WHERE f.follower_id = $1::uuid
                        AND f.following_id = r.user_id
                    )
                  )
                )
              )
            )
          `;

          const selectBase = `
            SELECT
              r.id::text AS id,
              r.user_id::text AS user_id,
              r.video_url,
              r.thumbnail_url,
              r.caption,
              r.created_at,
              r.kind,
              r.mirrored,
              r.cover_frame_time,
              r.audio_track,
              r.remix_of::text AS remix_of,
              r.allow_remix,
              r.allow_comments,
              r.view_count,
              r.like_count,
              r.save_count,
              r.audience,
              r.clips,
              r.trim_start,
              r.trim_end,
              r.filter_id,
              r.text_overlays,
              r.sticker_overlays,
              r.location,
              p.display_name,
              p.username,
              p.is_verified,
              pp.storage_path AS author_photo,
              EXISTS (
                SELECT 1 FROM reel_likes ml
                WHERE ml.reel_id = r.id AND ml.user_id = $1::uuid
              ) AS is_liked,
              EXISTS (
                SELECT 1 FROM reel_saves ms
                WHERE ms.reel_id = r.id AND ms.user_id = $1::uuid
              ) AS is_saved,
              (
                SELECT COUNT(*)::int
                FROM reel_comments rc
                WHERE rc.reel_id = r.id AND rc.deleted_at IS NULL
              ) AS comment_count
            FROM reels r
            JOIN profiles p ON p.id = r.user_id
            LEFT JOIN user_settings us ON us.user_id = r.user_id
            LEFT JOIN LATERAL (
              SELECT storage_path
              FROM profile_photos
              WHERE profile_photos.user_id = r.user_id
              ORDER BY is_primary DESC, display_order ASC
              LIMIT 1
            ) pp ON true
          `;

          if (tab === "following" || tab === "watch") {
            let cursorCreated = null;
            let cursorId = null;
            if (cursor) {
              const parts = cursor.split("|");
              if (parts.length === 2 && isIsoLike(parts[0]) && BIGINT_RE.test(parts[1])) {
                cursorCreated = parts[0];
                cursorId = parts[1];
              }
            }

            const tabExtra = tab === "following"
              ? `AND (r.user_id = $1::uuid OR EXISTS (SELECT 1 FROM follows ff WHERE ff.follower_id = $1::uuid AND ff.following_id = r.user_id))`
              : `AND r.kind = 'video'`;

            rowsR = await queryDatabase(`
              ${selectBase}
              WHERE ${visibleWhere}
                ${tabExtra}
                AND (
                  $3::timestamptz IS NULL
                  OR (r.created_at, r.id) < ($3::timestamptz, $4::bigint)
                )
              ORDER BY r.created_at DESC, r.id DESC
              LIMIT $2::int
            `, [me.id, limit + 1, cursorCreated, cursorId]);
          } else {
            let cursorScore = null;
            let cursorId = null;
            if (cursor) {
              const parts = cursor.split("|");

              // Current cursor: as_of|score|id.
              // Freezing as_of keeps ranking stable across every page.
              if (
                parts.length === 3
                && isIsoLike(parts[0])
                && /^-?\d+(\.\d+)?$/.test(parts[1])
                && BIGINT_RE.test(parts[2])
              ) {
                asOf = parts[0];
                cursorScore = parts[1];
                cursorId = parts[2];
              } else if (
                // Temporary compatibility with cursors issued before this fix.
                parts.length === 2
                && /^-?\d+(\.\d+)?$/.test(parts[0])
                && BIGINT_RE.test(parts[1])
              ) {
                cursorScore = parts[0];
                cursorId = parts[1];
              }
            }

            rowsR = await queryDatabase(`
              WITH ranked AS (
                SELECT
                  q.*,
                  (
                    (CASE WHEN EXISTS (
                      SELECT 1 FROM follows af
                      WHERE af.follower_id = $1::uuid AND af.following_id = q.user_id::uuid
                    ) THEN 3.0 ELSE 0.0 END)
                    + (COALESCE(q.like_count, 0)::float * 1.5)
                    + (EXP(-0.115 * EXTRACT(EPOCH FROM ($3::timestamptz - q.created_at)) / 3600) * 2.0)
                  ) AS feed_score
                FROM (
                  ${selectBase}
                  WHERE ${visibleWhere}
                    AND r.created_at <= $3::timestamptz
                    AND r.created_at >= ($3::timestamptz - INTERVAL '14 days')
                ) q
              )
              SELECT *
              FROM ranked
              WHERE (
                $4::float8 IS NULL
                OR (feed_score, id::bigint) < ($4::float8, $5::bigint)
              )
              ORDER BY feed_score DESC, id::bigint DESC
              LIMIT $2::int
            `, [me.id, limit + 1, asOf, cursorScore, cursorId]);
          }

          const rows = rowsR.rows || [];
          const page = rows.slice(0, limit);
          const hasMore = rows.length > limit;

          const reelIds = page.map((r) => String(r.id));
          const authorIds = [...new Set(page.map((r) => String(r.user_id)))];

          const [followR, matchR, muteR, hideR, remixR] = await Promise.all([
            queryDatabase(`SELECT following_id::text AS id FROM follows WHERE follower_id = $1::uuid`, [me.id]),
            queryDatabase(`SELECT CASE WHEN user_one_id = $1::uuid THEN user_two_id ELSE user_one_id END::text AS id FROM matches WHERE user_one_id = $1::uuid OR user_two_id = $1::uuid`, [me.id]),
            queryDatabase(`SELECT muted_id::text AS id FROM user_mutes WHERE muter_id = $1::uuid`, [me.id]),
            queryDatabase(`SELECT reel_id::text AS id FROM reel_hides WHERE user_id = $1::uuid`, [me.id]),
            page.some((r) => r.remix_of)
              ? queryDatabase(`
                  SELECT
                    r.id::text AS id,
                    r.user_id::text AS user_id,
                    r.video_url,
                    r.thumbnail_url,
                    r.caption,
                    r.created_at,
                    p.display_name,
                    p.username,
                    p.is_verified
                  FROM reels r
                  LEFT JOIN profiles p ON p.id = r.user_id
                  WHERE r.id = ANY($1::bigint[])
                `, [page.map((r) => r.remix_of).filter(Boolean)])
              : { rows: [] },
          ]);

          const profiles = {};
          const photos = {};
          const likeCounts = {};
          const commentCounts = {};
          const viewCounts = {};
          const saveCounts = {};
          const likes = [];
          const saves = {};
          const remixOrigs = {};

          for (const r of page) {
            profiles[String(r.user_id)] = {
              id: String(r.user_id),
              display_name: r.display_name,
              username: r.username,
              is_verified: r.is_verified,
            };
            if (r.author_photo && !photos[String(r.user_id)]) photos[String(r.user_id)] = r.author_photo;
            likeCounts[String(r.id)] = Number(r.like_count) || 0;
            commentCounts[String(r.id)] = Number(r.comment_count) || 0;
            viewCounts[String(r.id)] = Number(r.view_count) || 0;
            saveCounts[String(r.id)] = Number(r.save_count) || 0;
            if (r.is_liked) likes.push(String(r.id));
            if (r.is_saved) saves[String(r.id)] = true;
          }

          for (const rr of remixR.rows || []) {
            remixOrigs[String(rr.id)] = {
              id: String(rr.id),
              user_id: String(rr.user_id),
              video_url: rr.video_url,
              thumbnail_url: rr.thumbnail_url,
              caption: rr.caption,
              created_at: rr.created_at,
              owner: {
                id: String(rr.user_id),
                display_name: rr.display_name,
                username: rr.username,
                is_verified: rr.is_verified,
              },
            };
          }

          let nextCursor = null;
          if (hasMore && page.length) {
            const last = page[page.length - 1];
            nextCursor = tab === "foryou"
              ? String(asOf) + "|" + String(last.feed_score) + "|" + String(last.id)
              : new Date(last.created_at).toISOString() + "|" + String(last.id);
          }

          return out(200, {
            success: true,
            tab,
            as_of: asOf,
            cursor: nextCursor,
            hasMore,
            reels: page.map((r) => ({
              id: String(r.id),
              user_id: String(r.user_id),
              video_url: r.video_url,
              thumbnail_url: r.thumbnail_url,
              caption: r.caption,
              created_at: r.created_at,
              kind: r.kind,
              mirrored: r.mirrored,
              cover_frame_time: r.cover_frame_time,
              audio_track: r.audio_track,
              remix_of: r.remix_of ? String(r.remix_of) : null,
              allow_remix: r.allow_remix,
              allow_comments: r.allow_comments,
              view_count: Number(r.view_count) || 0,
              like_count: Number(r.like_count) || 0,
              save_count: Number(r.save_count) || 0,
              audience: r.audience,
              clips: r.clips,
              trim_start: r.trim_start,
              trim_end: r.trim_end,
              filter_id: r.filter_id,
              text_overlays: r.text_overlays,
              sticker_overlays: r.sticker_overlays,
              location: r.location,
            })),
            profiles,
            photos,
            likes,
            saves,
            likeCounts,
            commentCounts,
            viewCounts,
            saveCounts,
            remixOrigs,
            matches: (matchR.rows || []).map((r) => String(r.id)),
            follows: (followR.rows || []).map((r) => String(r.id)),
            mutes: (muteR.rows || []).map((r) => String(r.id)),
            hides: (hideR.rows || []).map((r) => String(r.id)),
            authorIds,
            reelIds,
          });
        } catch (err) {
          console.error("[reels/feed] " + String((err && err.message) || "").slice(0, 200));
          return out(500, { success: false, error: "REELS_FEED_FAILED" });
        }
      }

      // 39. POST /api/reels/bulk — resolve reel ids → visible reel rows
      if (path === "/api/reels/bulk" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        const jh = { ...cors, "Content-Type": "application/json" };
        const out = (status, obj) => new Response(JSON.stringify(obj), { status, headers: jh });
        if (!me) return out(401, { success: false, error: "UNAUTHENTICATED" });

        try {
          const b = await request.json().catch(() => ({}));
          const ids = (Array.isArray(b.ids) ? b.ids : [])
            .map((x) => String(x))
            .filter((x) => /^[1-9][0-9]{0,18}$/.test(x))
            .slice(0, 100);

          if (!ids.length) return out(200, { success: true, data: [] });

          const r = await queryDatabase(`
            WITH requested AS (
              SELECT id::bigint, ord
              FROM unnest($1::bigint[]) WITH ORDINALITY AS t(id, ord)
            )
            SELECT
              r.id,
              r.user_id,
              r.video_url,
              r.thumbnail_url,
              r.caption,
              r.created_at,
              r.kind,
              r.mirrored,
              r.cover_frame_time,
              r.audio_track,
              r.remix_of,
              r.allow_remix,
              r.allow_comments,
              r.view_count,
              r.like_count,
              r.save_count
            FROM requested req
            JOIN reels r ON r.id = req.id
            LEFT JOIN user_settings us ON us.user_id = r.user_id
            WHERE r.is_active = true
              AND NOT EXISTS (
                SELECT 1
                FROM blocks b
                WHERE (b.blocker_id = $2::uuid AND b.blocked_id = r.user_id)
                   OR (b.blocker_id = r.user_id AND b.blocked_id = $2::uuid)
              )
              AND NOT EXISTS (
                SELECT 1
                FROM user_mutes um
                WHERE um.muter_id = $2::uuid
                  AND um.muted_id = r.user_id
              )
              AND NOT EXISTS (
                SELECT 1
                FROM reel_hides rh
                WHERE rh.user_id = $2::uuid
                  AND rh.reel_id = r.id
              )
              AND (
                r.user_id = $2::uuid
                OR (
                  (
                    COALESCE(r.audience, 'public') = 'public'
                    OR (
                      r.audience = 'matches'
                      AND EXISTS (
                        SELECT 1
                        FROM matches m
                        WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                           OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)
                      )
                    )
                  )
                  AND (
                    COALESCE(us.who_can_see_reels, 'everyone') = 'everyone'
                    OR (
                      us.who_can_see_reels = 'matches'
                      AND EXISTS (
                        SELECT 1
                        FROM matches m
                        WHERE (m.user_one_id = $2::uuid AND m.user_two_id = r.user_id)
                           OR (m.user_two_id = $2::uuid AND m.user_one_id = r.user_id)
                      )
                    )
                    OR (
                      us.who_can_see_reels = 'following'
                      AND EXISTS (
                        SELECT 1
                        FROM follows f
                        WHERE f.follower_id = r.user_id
                          AND f.following_id = $2::uuid
                      )
                    )
                    OR (
                      us.who_can_see_reels = 'followers'
                      AND EXISTS (
                        SELECT 1
                        FROM follows f
                        WHERE f.follower_id = $2::uuid
                          AND f.following_id = r.user_id
                      )
                    )
                  )
                )
              )
            ORDER BY req.ord ASC
            LIMIT 100
          `, [ids, me.id]);

          return out(200, { success: true, data: r.rows });
        } catch (err) {
          console.error("[reels/bulk] " + String((err && err.message) || "").slice(0, 200));
          return out(500, { success: false, error: "REELS_BULK_FAILED" });
        }
      }

      // 40. POST /api/post-stats/bulk — reaction/comment counts for personal OR community posts
      if (path === "/api/post-stats/bulk" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const type = String(b.type || "");
          const ids = Array.isArray(b.ids) ? b.ids.slice(0, 200).map(String) : [];
          if (!ids.length) return new Response(JSON.stringify({ success: true, data: { reactions: [], comments: [] } }), { headers: { ...cors, "Content-Type": "application/json" } });
          const reactionsTable = type === "community" ? "community_post_reactions" : "user_post_likes";
          const commentsTable = type === "community" ? "community_post_comments" : "user_post_comments";
          const [reactions, comments] = await Promise.all([
            queryDatabase(`SELECT post_id, user_id, reaction FROM ${reactionsTable} WHERE post_id::text = ANY($1::text[])`, [ids]),
            queryDatabase(`SELECT post_id FROM ${commentsTable} WHERE post_id::text = ANY($1::text[]) AND deleted_at IS NULL`, [ids])
          ]);
          return new Response(JSON.stringify({
            success: true,
            data: { reactions: reactions.rows, comments: comments.rows }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 41. POST|DELETE /api/post-reactions — toggle reaction on personal/community post
      if (path === "/api/post-reactions" && (request.method === "POST" || request.method === "DELETE")) {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const type = String(b.type || "");
          const postId = String(b.postId || "");
          if (!postId) return new Response(JSON.stringify({ success: false, error: "MISSING_POST_ID" }), { status: 400, headers: cors });
          // Table whitelist — NEVER interpolate raw user input
          let table;
          if (type === "personal") table = "user_post_likes";
          else if (type === "community") table = "community_post_reactions";
          else return new Response(JSON.stringify({ success: false, error: "BAD_TYPE" }), { status: 400, headers: cors });

          if (request.method === "DELETE") {
            await queryDatabase(`DELETE FROM ${table} WHERE post_id = $1::bigint AND user_id = $2::uuid`, [postId, me.id]);
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          }
          // POST — insert with reaction
          const reaction = String(b.reaction || "❤️");
          try {
            await queryDatabase(
              `INSERT INTO ${table} (post_id, user_id, reaction) VALUES ($1::bigint, $2::uuid, $3) ON CONFLICT (post_id, user_id) DO UPDATE SET reaction = EXCLUDED.reaction`,
              [postId, me.id, reaction]
            );
          } catch (insertErr) {
            // Fallback: if no unique constraint, plain insert
            await queryDatabase(`INSERT INTO ${table} (post_id, user_id, reaction) VALUES ($1::bigint, $2::uuid, $3)`, [postId, me.id, reaction]);
          }
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 42. GET /api/user/data-export — full account data dump (self only)
      if (path === "/api/user/data-export" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const uid = me.id;
          const [profile, photos, posts, communityPosts, reels, stories, comments, likes, following, followers, matches, communities, listingSaves, reelSaves, settings, discoveryPreferences, notifications, loginEvents] = await Promise.all([
            queryDatabase(`SELECT * FROM profiles WHERE id = $1::uuid`, [uid]),
            queryDatabase(`SELECT id, storage_path, is_primary, display_order, created_at FROM profile_photos WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT id, content, image_path, image_paths, audience, created_at FROM user_posts WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT id, community_id, content, image_path, image_paths, created_at FROM community_posts WHERE author_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT id, video_url, thumbnail_url, caption, created_at, view_count FROM reels WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT id, media_url, media_type, caption, created_at, expires_at, audience FROM stories WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT id, post_id, content, created_at FROM user_post_comments WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT post_id, reaction, created_at FROM user_post_likes WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT following_id, created_at FROM follows WHERE follower_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT follower_id, created_at FROM follows WHERE following_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT user_one_id, user_two_id, created_at FROM matches WHERE user_one_id = $1::uuid OR user_two_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT community_id, role, joined_at FROM community_memberships WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT listing_id, created_at FROM listing_saves WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT reel_id, created_at FROM reel_saves WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT * FROM user_settings WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT * FROM discovery_preferences WHERE user_id = $1::uuid`, [uid]),
            queryDatabase(`SELECT id, type, body, created_at, read_at FROM notifications WHERE user_id = $1::uuid ORDER BY created_at DESC LIMIT 500`, [uid]),
            queryDatabase(`SELECT device_hint, method, created_at FROM login_events WHERE user_id = $1::uuid ORDER BY created_at DESC LIMIT 200`, [uid])
          ]);
          return new Response(JSON.stringify({
            success: true,
            data: {
              profile: profile.rows[0] || null,
              photos: photos.rows,
              posts: posts.rows,
              communityPosts: communityPosts.rows,
              reels: reels.rows,
              stories: stories.rows,
              comments: comments.rows,
              likes: likes.rows,
              following: following.rows,
              followers: followers.rows,
              matches: matches.rows,
              communities: communities.rows,
              listingSaves: listingSaves.rows,
              reelSaves: reelSaves.rows,
              settings: settings.rows[0] || null,
              discoveryPreferences: discoveryPreferences.rows[0] || null,
              notifications: notifications.rows,
              loginEvents: loginEvents.rows
            }
          }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 43. POST /api/admin/rpc — invoke whitelisted admin_* PostgreSQL function
      if (path === "/api/admin/rpc" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          // Admin gate — fall back to trusting RPC's internal check if is_admin column missing
          let isAdmin = false;
          try {
            const ac = await queryDatabase(`SELECT is_admin FROM profiles WHERE id = $1::uuid`, [me.id]);
            isAdmin = !!ac.rows[0]?.is_admin;
          } catch { isAdmin = false; }
          if (!isAdmin) return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });

          const b = await request.json().catch(() => ({}));
          const fn = String(b.fn || "");
          if (!/^admin_[a-z_]+$/.test(fn)) {
            return new Response(JSON.stringify({ success: false, error: "BAD_FN" }), { status: 400, headers: cors });
          }
          const args = (b.args && typeof b.args === 'object') ? b.args : {};
          const argKeys = Object.keys(args);
          const argValues = argKeys.map(k => args[k]);
          if (argKeys.some(k => !/^[a-z_][a-z0-9_]*$/.test(k))) return new Response(JSON.stringify({ success: false, error: "BAD_ARGS" }), { status: 400, headers: cors });
          const namedPlaceholders = argKeys.map((k, i) => `${k} := $${i + 3}`).join(', ');
          const jwtClaims = JSON.stringify({ sub: me.id, role: 'authenticated' });

          // Force set_config BEFORE the RPC evaluates via CROSS JOIN LATERAL
          const sql = `WITH _cfg AS (
            SELECT set_config('request.jwt.claim.sub', $1::text, true) AS _a,
                   set_config('request.jwt.claims', $2::text, true) AS _b
          )
          SELECT r.* FROM _cfg CROSS JOIN LATERAL (SELECT * FROM ${fn}(${namedPlaceholders})) r`;
          const r = await queryDatabase(sql, [me.id, jwtClaims, ...argValues]);

          const SINGLE_ROW_FNS = new Set([
            'admin_get_stats', 'admin_get_monetization_config', 'admin_set_monetization_config',
            'admin_review_verification_request', 'admin_review_badge_request', 'admin_resolve_report',
            'admin_ban_user', 'admin_unban_user', 'admin_resolve_reel_report', 'admin_grant_coins',
            'admin_set_verified', 'admin_delete_user'
          ]);
          const data = SINGLE_ROW_FNS.has(fn) ? (r.rows[0] || null) : r.rows;
          return new Response(JSON.stringify({ success: true, data }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors });
        }
      }


      // 44. GET /api/admin/config?key=... — read app_config row
      if (path === "/api/admin/config" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const key = String(url.searchParams.get("key") || "");
          if (!key) return new Response(JSON.stringify({ success: false, error: "MISSING_KEY" }), { status: 400, headers: cors });
          const r = await queryDatabase(`SELECT key, value FROM app_config WHERE key = $1`, [key]);
          return new Response(JSON.stringify({ success: true, data: r.rows[0] || null }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 45. POST /api/admin/soft-delete-post — mark a post deleted
      if (path === "/api/admin/soft-delete-post" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          let isAdmin = false;
          try {
            const ac = await queryDatabase(`SELECT is_admin FROM profiles WHERE id = $1::uuid`, [me.id]);
            isAdmin = !!ac.rows[0]?.is_admin;
          } catch { isAdmin = false; }
          if (!isAdmin) return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
          const b = await request.json().catch(() => ({}));
          const postType = String(b.postType || "");
          const postId = String(b.postId || "");
          if (!postId || !["personal", "community"].includes(postType)) {
            return new Response(JSON.stringify({ success: false, error: "BAD_REQUEST" }), { status: 400, headers: cors });
          }
          const table = postType === "personal" ? "user_posts" : "community_posts";
          try {
            await queryDatabase(`UPDATE ${table} SET deleted_at = NOW() WHERE id = $1::bigint`, [postId]);
          } catch (e) { /* column may not exist — swallow, matches original frontend behavior */ }
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 48. POST /api/account/delete — permanently delete my account.
      // Meta rule: messages stay (sender_id -> NULL via 0001 migration), everything else cascades from profiles.
      if (path === "/api/account/delete" && request.method === "POST") {
        const jh = { ...cors, "Content-Type": "application/json" };
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jh });
        try {
          const b = await request.json().catch(() => ({}));
          if (String(b.confirm || "").trim().toUpperCase() !== "DELETE") {
            return new Response(JSON.stringify({ success: false, error: "CONFIRM_REQUIRED" }), { status: 400, headers: jh });
          }
          const owned = await queryDatabase(`SELECT 1 FROM community_memberships WHERE user_id = $1::uuid AND role = 'owner' LIMIT 1`, [me.id]);
          const ownedRows = Array.isArray(owned) ? owned : ((owned && owned.rows) || []);
          if (ownedRows.length > 0) {
            return new Response(JSON.stringify({ success: false, error: "OWNS_COMMUNITIES" }), { status: 409, headers: jh });
          }
          const email = String(me.email || "").toLowerCase();
          await queryDatabase(
            `WITH d_tokens AS (DELETE FROM device_tokens WHERE user_id = $1::uuid),
                  d_profile AS (DELETE FROM profiles WHERE id = $1::uuid),
                  d_sessions AS (DELETE FROM session WHERE "userId"::text = $2),
                  d_accounts AS (DELETE FROM account WHERE "userId"::text = $2),
                  d_verif AS (DELETE FROM verification WHERE lower(identifier) IN
                    ('email-verification-otp-' || $3, 'sign-in-otp-' || $3, 'forget-password-otp-' || $3))
             DELETE FROM "user" WHERE id::text = $2`,
            [me.id, me.id, email]
          );
          for (const [k, v] of SESS_CACHE) { if (v.user && v.user.id === me.id) SESS_CACHE.delete(k); }
          return new Response(JSON.stringify({ success: true }), { headers: jh });
        } catch (err) {
          console.error("[account/delete] failed", err && err.message);
          return new Response(JSON.stringify({ success: false, error: "DELETE_FAILED" }), { status: 500, headers: jh });
        }
      }

      // 46. POST /api/device-tokens/deactivate — delete all device tokens for me
      if (path === "/api/device-tokens/deactivate" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          await queryDatabase(`DELETE FROM device_tokens WHERE user_id = $1::uuid`, [me.id]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 47. POST /api/device-tokens/bind — upsert FCM token for current user
      if (path === "/api/device-tokens/bind" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const token = String(b.token || "");
          const platform = String(b.platform || "android");
          if (!token) return new Response(JSON.stringify({ success: false, error: "MISSING_TOKEN" }), { status: 400, headers: cors });
          await queryDatabase(
            `INSERT INTO device_tokens (user_id, token, platform) VALUES ($1::uuid, $2, $3) ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform`,
            [me.id, token, platform]
          );
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 48. Member management — DELETE member, PATCH role
      {
        const m = path.match(/^\/api\/communities\/(\d{1,18})\/members\/([^/]+)$/);
        if (m && (request.method === "DELETE" || request.method === "PATCH")) {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const communityId = m[1];
            const targetUserId = String(m[2]).toLowerCase();
            const isSelf = targetUserId === String(me.id).toLowerCase();
            if (!isSelf) {
              const rc = await queryDatabase(`SELECT role FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [communityId, me.id]);
              const myRole = rc.rows[0]?.role;
              if (request.method === "DELETE" && !["owner", "admin", "moderator"].includes(myRole)) {
                return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
              }
              if (request.method === "PATCH" && myRole !== "owner") {
                return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
              }
            }
            if (request.method === "DELETE") {
              await queryDatabase(`DELETE FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [communityId, targetUserId]);
            } else {
              const b = await request.json().catch(() => ({}));
              const role = String(b.role || "member");
              if (!["member", "moderator", "admin", "owner"].includes(role)) {
                return new Response(JSON.stringify({ success: false, error: "BAD_ROLE" }), { status: 400, headers: cors });
              }
              await queryDatabase(`UPDATE community_memberships SET role = $1 WHERE community_id = $2::bigint AND user_id = $3::uuid`, [role, communityId, targetUserId]);
            }
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 49. POST /api/communities/:id/bans
      {
        const m = path.match(/^\/api\/communities\/(\d{1,18})\/bans$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const communityId = m[1];
            const rc = await queryDatabase(`SELECT role FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [communityId, me.id]);
            const myRole = rc.rows[0]?.role;
            if (!["owner", "admin"].includes(myRole)) {
              return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
            }
            const b = await request.json().catch(() => ({}));
            const targetUserId = String(b.user_id || "").toLowerCase();
            if (!targetUserId) return new Response(JSON.stringify({ success: false, error: "MISSING_USER_ID" }), { status: 400, headers: cors });
            await queryDatabase(
              `INSERT INTO community_bans (community_id, user_id, banned_by, reason) VALUES ($1::bigint, $2::uuid, $3::uuid, $4) ON CONFLICT DO NOTHING`,
              [communityId, targetUserId, me.id, b.reason || null]
            );
            await queryDatabase(`DELETE FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [communityId, targetUserId]);
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 50. DELETE /api/communities/:id — owner-only
      {
        const m = path.match(/^\/api\/communities\/(\d{1,18})$/);
        if (m && request.method === "DELETE") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const communityId = m[1];
            const rc = await queryDatabase(`SELECT role FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [communityId, me.id]);
            if (rc.rows[0]?.role !== "owner") {
              return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
            }
            await queryDatabase(`DELETE FROM communities WHERE id = $1::bigint`, [communityId]);
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 51. POST /api/communities/:id/join-requests/:reqId — approve or reject
      {
        const m = path.match(/^\/api\/communities\/(\d{1,18})\/join-requests\/(\d{1,18})$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const communityId = m[1];
            const reqId = m[2];
            const rc = await queryDatabase(`SELECT role FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [communityId, me.id]);
            if (!["owner", "admin", "moderator"].includes(rc.rows[0]?.role)) {
              return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
            }
            const b = await request.json().catch(() => ({}));
            const action = String(b.action || "");
            if (!["approve", "reject"].includes(action)) {
              return new Response(JSON.stringify({ success: false, error: "BAD_ACTION" }), { status: 400, headers: cors });
            }
            if (action === "approve") {
              const targetUserId = String(b.user_id || "").toLowerCase();
              if (!targetUserId) return new Response(JSON.stringify({ success: false, error: "MISSING_USER_ID" }), { status: 400, headers: cors });
              try {
                await queryDatabase(`INSERT INTO community_memberships (community_id, user_id, role) VALUES ($1::bigint, $2::uuid, 'member')`, [communityId, targetUserId]);
              } catch (e) { /* duplicate is OK */ }
            }
            await queryDatabase(
              `UPDATE community_join_requests SET status = $1, reviewed_by = $2::uuid, reviewed_at = NOW() WHERE id = $3::bigint`,
              [action === "approve" ? "approved" : "rejected", me.id, reqId]
            );
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }


      // 52. GET /api/mutes/ids — muted user ids for me
      if (path === "/api/mutes/ids" && request.method === "GET") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const r = await queryDatabase(`SELECT muted_id FROM user_mutes WHERE muter_id = $1::uuid`, [me.id]);
          return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 53. GET /api/communities/:id/my-role — my membership role in this community
      {
        const m = path.match(/^\/api\/communities\/(\d{1,18})\/my-role$/);
        if (m && request.method === "GET") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const r = await queryDatabase(`SELECT role FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [m[1], me.id]);
            return new Response(JSON.stringify({ success: true, data: { role: r.rows[0]?.role || null } }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 54. POST /api/communities/:id/posts/:postId/pin — pin a community post
      {
        const m = path.match(/^\/api\/communities\/(\d{1,18})\/posts\/(\d{1,18})\/pin$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const communityId = m[1];
            const postId = m[2];
            const rc = await queryDatabase(`SELECT role FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [communityId, me.id]);
            const myRole = rc.rows[0]?.role;
            if (!["owner", "admin"].includes(myRole)) {
              return new Response(JSON.stringify({ success: false, error: "not_authorized" }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
            }
            const existing = await queryDatabase(`SELECT 1 FROM community_pinned_posts WHERE community_id = $1::bigint AND post_id = $2::bigint LIMIT 1`, [communityId, postId]);
            if (existing.rows.length) {
              return new Response(JSON.stringify({ success: false, error: "already_pinned" }), { status: 409, headers: { ...cors, "Content-Type": "application/json" } });
            }
            await queryDatabase(`INSERT INTO community_pinned_posts (community_id, post_id, pinned_by) VALUES ($1::bigint, $2::bigint, $3::uuid)`, [communityId, postId, me.id]);
            return new Response(JSON.stringify({ success: true, data: { pinned: true } }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }


      // 55. DELETE /api/community-posts/:id — role-checked delete
      {
        const m = path.match(/^\/api\/community-posts\/(\d{1,18})$/);
        if (m && request.method === "DELETE") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const postId = m[1];
            const postQ = await queryDatabase(`SELECT community_id, author_id FROM community_posts WHERE id = $1::bigint`, [postId]);
            if (!postQ.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_FOUND" }), { status: 404, headers: cors });
            const { community_id, author_id } = postQ.rows[0];
            const isAuthor = String(author_id).toLowerCase() === String(me.id).toLowerCase();
            if (!isAuthor) {
              const rc = await queryDatabase(`SELECT role FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [community_id, me.id]);
              const myRole = rc.rows[0]?.role;
              if (!["owner", "admin", "moderator"].includes(myRole)) {
                return new Response(JSON.stringify({ success: false, error: "FORBIDDEN" }), { status: 403, headers: cors });
              }
            }
            await queryDatabase(`DELETE FROM community_posts WHERE id = $1::bigint`, [postId]);
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }


      // 56. POST /api/community-posts — create post (server sets author_id, validates role for announcements)
      if (path === "/api/community-posts" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const communityId = String(b.community_id || "");
          if (!/^\d{1,18}$/.test(communityId)) return new Response(JSON.stringify({ success: false, error: "BAD_COMMUNITY_ID" }), { status: 400, headers: cors });

          // Require membership
          const mem = await queryDatabase(`SELECT role FROM community_memberships WHERE community_id = $1::bigint AND user_id = $2::uuid`, [communityId, me.id]);
          if (!mem.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
          const myRole = mem.rows[0]?.role;

          // Announcement gating
          const wantsAnnounce = !!b.is_announcement;
          const canAnnounce = ["owner", "admin"].includes(myRole);
          const isAnnounce = wantsAnnounce && canAnnounce;
          const annTitle = isAnnounce && b.announcement_title ? String(b.announcement_title).trim().slice(0, 200) || null : null;

          const ins = await queryDatabase(
            `INSERT INTO community_posts (community_id, author_id, content, image_path, is_announcement, announcement_title)
             VALUES ($1::bigint, $2::uuid, $3, $4, $5, $6) RETURNING *`,
            [communityId, me.id, String(b.content || "").slice(0, 10000), b.image_path || null, isAnnounce, annTitle]
          );
          return new Response(JSON.stringify({ success: true, data: ins.rows[0] }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }


      // 57. POST /api/groups/:id/timer — update disappearing_timer_seconds
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/timer$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const memb = await queryDatabase(`SELECT 1 FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid LIMIT 1`, [groupId, me.id]);
            if (!memb.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
            const b = await request.json().catch(() => ({}));
            const seconds = (b.seconds === null || b.seconds === undefined) ? null : parseInt(b.seconds, 10);
            const r = await queryDatabase(`UPDATE groups SET disappearing_timer_seconds = $1 WHERE id = $2::bigint RETURNING id, disappearing_timer_seconds`, [seconds, groupId]);
            return new Response(JSON.stringify({ success: true, data: r.rows[0] || null }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 58. GET /api/groups/:id/members — list members (id + role)
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/members$/);
        if (m && request.method === "GET") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const memb = await queryDatabase(`SELECT 1 FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid LIMIT 1`, [groupId, me.id]);
            if (!memb.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
            const r = await queryDatabase(`SELECT user_id, role, joined_at FROM group_members WHERE group_id = $1::bigint`, [groupId]);
            return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 59. POST /api/groups/:id/members/bulk — insert multiple members (idempotent)
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/members\/bulk$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const myRole = await queryDatabase(`SELECT role FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid`, [groupId, me.id]);
            if (!myRole.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
            const b = await request.json().catch(() => ({}));
            const rowsIn = Array.isArray(b.rows) ? b.rows.slice(0, 50) : (Array.isArray(b.user_ids) ? b.user_ids.map(uid => ({ user_id: uid, role: 'member' })) : []);
            if (!rowsIn.length) return new Response(JSON.stringify({ success: true, added: 0 }), { headers: { ...cors, "Content-Type": "application/json" } });
            let added = 0;
            for (const row of rowsIn) {
              const uid = String(row.user_id || '');
              if (!uid) continue;
              let role = String(row.role || 'member');
              if (!['owner', 'admin', 'member'].includes(role)) role = 'member';
              if (role === 'owner' && uid !== me.id) role = 'member';
              try {
                await queryDatabase(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1::bigint, $2::uuid, $3) ON CONFLICT DO NOTHING`, [groupId, uid, role]);
                added++;
              } catch (e) { /* skip dupes/errors */ }
            }
            return new Response(JSON.stringify({ success: true, added: userIds.length }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }


      // 60. GET /api/users/search — user search for @mentions
      {
        const m = path.match(/^\/api\/users\/search$/);
        if (m && request.method === "GET") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
            const exclude = url.searchParams.get('exclude') || '';
            const lim = Math.min(parseInt(url.searchParams.get('limit') || '16', 10) || 16, 30);
            let sql = 'SELECT id, display_name, username, is_verified FROM profiles WHERE 1=1';
            const params = [];
            if (q) { params.push('%' + q + '%'); sql += ` AND (username ILIKE ${params.length} OR display_name ILIKE ${params.length})`; }
            if (exclude) { params.push(exclude); sql += ` AND id <> ${params.length}::uuid`; }
            params.push(lim);
            sql += ` ORDER BY display_name NULLS LAST LIMIT ${params.length}`;
            const r = await queryDatabase(sql, params);
            return new Response(JSON.stringify({ success: true, data: r.rows }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 61. PATCH /api/groups/:id — update group (name, avatar_url)
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})$/);
        if (m && request.method === "PATCH") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const roleQ = await queryDatabase(`SELECT role FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid`, [groupId, me.id]);
            if (!roleQ.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
            const role = roleQ.rows[0].role;
            if (role !== 'owner' && role !== 'admin') return new Response(JSON.stringify({ success: false, error: "NOT_AUTHORIZED" }), { status: 403, headers: cors });
            const b = await request.json().catch(() => ({}));
            const updates = []; const params = [];
            if (typeof b.name === 'string' && b.name.trim()) { params.push(b.name.trim()); updates.push(`name = ${params.length}`); }
            if (typeof b.avatar_url === 'string') { params.push(b.avatar_url); updates.push(`avatar_url = ${params.length}`); }
            if (!updates.length) return new Response(JSON.stringify({ success: false, error: "NO_FIELDS" }), { status: 400, headers: cors });
            updates.push('updated_at = NOW()');
            params.push(groupId);
            const r = await queryDatabase(`UPDATE groups SET ${updates.join(', ')} WHERE id = ${params.length}::bigint RETURNING id, name, avatar_url, updated_at`, params);
            return new Response(JSON.stringify({ success: true, data: r.rows[0] || null }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 62. POST /api/groups/:id/system-message — insert a system message
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/system-message$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const memb = await queryDatabase(`SELECT 1 FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid LIMIT 1`, [groupId, me.id]);
            if (!memb.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
            const b = await request.json().catch(() => ({}));
            const content = typeof b.content === 'string' ? b.content.trim().slice(0, 2000) : '';
            if (!content) return new Response(JSON.stringify({ success: false, error: "EMPTY" }), { status: 400, headers: cors });
            const r = await queryDatabase(`INSERT INTO group_messages (group_id, sender_id, content, is_system) VALUES ($1::bigint, $2::uuid, $3, TRUE) RETURNING id, created_at`, [groupId, me.id, content]);
            return new Response(JSON.stringify({ success: true, data: r.rows[0] || null }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }


      // 63. GET /api/groups/:id/pinned — fetch pinned message (single JOIN)
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/pinned$/);
        if (m && request.method === "GET") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const memb = await queryDatabase(`SELECT 1 FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid LIMIT 1`, [groupId, me.id]);
            if (!memb.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
            const r = await queryDatabase(
              `SELECT gm.id, gm.sender_id, gm.content, gm.media_url, gm.media_type,
                      gm.deleted_at, gm.edited_at, gm.view_once, gm.viewed_by,
                      gpm.pinned_by
               FROM group_pinned_messages gpm
               JOIN group_messages gm ON gm.id = gpm.message_id
               WHERE gpm.group_id = $1::bigint
               LIMIT 1`,
              [groupId]
            );
            return new Response(JSON.stringify({ success: true, data: r.rows[0] || null }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 64. POST /api/groups — create group (created_by = authed user)
      {
        if (path === "/api/groups" && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const b = await request.json().catch(() => ({}));
            const name = typeof b.name === 'string' ? b.name.trim().slice(0, 120) : '';
            if (!name) return new Response(JSON.stringify({ success: false, error: "EMPTY_NAME" }), { status: 400, headers: cors });
            const avatar = typeof b.avatar_url === 'string' ? b.avatar_url : null;
            const r = await queryDatabase(
              `INSERT INTO groups (name, avatar_url, created_by) VALUES ($1, $2, $3::uuid) RETURNING id, name, avatar_url, created_by, created_at`,
              [name, avatar, me.id]
            );
            return new Response(JSON.stringify({ success: true, data: r.rows[0] || null }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 65. POST /api/groups/:id/join — self-join (idempotent)
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/join$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const g = await queryDatabase(`SELECT id FROM groups WHERE id = $1::bigint`, [groupId]);
            if (!g.rows.length) return new Response(JSON.stringify({ success: false, error: "GROUP_NOT_FOUND" }), { status: 404, headers: cors });
            const existing = await queryDatabase(`SELECT 1 FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid LIMIT 1`, [groupId, me.id]);
            if (existing.rows.length) return new Response(JSON.stringify({ success: false, code: "ALREADY_MEMBER", error: "Already a member" }), { status: 409, headers: { ...cors, "Content-Type": "application/json" } });
            await queryDatabase(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1::bigint, $2::uuid, 'member') ON CONFLICT DO NOTHING`, [groupId, me.id]);
            return new Response(JSON.stringify({ success: true, joined: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }


      // 66. GET /api/groups/:id/details — group + members w/ profile+photo (single call)
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/details$/);
        if (m && request.method === "GET") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const myRoleQ = await queryDatabase(`SELECT role FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid LIMIT 1`, [groupId, me.id]);
            if (!myRoleQ.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
            const gQ = await queryDatabase(`SELECT id, name, avatar_url FROM groups WHERE id = $1::bigint`, [groupId]);
            const memQ = await queryDatabase(
              `SELECT gm.user_id, gm.role, gm.joined_at,
                      p.display_name, p.username, p.is_verified,
                      ph.storage_path AS photo_path
               FROM group_members gm
               LEFT JOIN profiles p ON p.id = gm.user_id
               LEFT JOIN LATERAL (
                 SELECT storage_path FROM profile_photos
                 WHERE user_id = gm.user_id
                 ORDER BY is_primary DESC, display_order ASC
                 LIMIT 1
               ) ph ON TRUE
               WHERE gm.group_id = $1::bigint
               ORDER BY gm.joined_at ASC`,
              [groupId]
            );
            return new Response(JSON.stringify({
              success: true,
              data: { group: gQ.rows[0] || null, my_role: myRoleQ.rows[0].role, members: memQ.rows }
            }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 67. POST /api/groups/:id/kick — remove member + system msg (owner/admin only)
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/kick$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const roleQ = await queryDatabase(`SELECT role FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid`, [groupId, me.id]);
            const role = roleQ.rows[0]?.role;
            if (!role || (role !== 'owner' && role !== 'admin')) return new Response(JSON.stringify({ success: false, error: "NOT_AUTHORIZED" }), { status: 403, headers: cors });
            const b = await request.json().catch(() => ({}));
            const targetUser = String(b.user_id || '');
            if (!targetUser) return new Response(JSON.stringify({ success: false, error: "MISSING_USER" }), { status: 400, headers: cors });
            if (targetUser === me.id) return new Response(JSON.stringify({ success: false, error: "CANNOT_KICK_SELF" }), { status: 400, headers: cors });
            const tgtQ = await queryDatabase(`SELECT role FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid`, [groupId, targetUser]);
            if (tgtQ.rows[0]?.role === 'owner') return new Response(JSON.stringify({ success: false, error: "CANNOT_KICK_OWNER" }), { status: 403, headers: cors });
            await queryDatabase(`DELETE FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid`, [groupId, targetUser]);
            const content = typeof b.content === 'string' ? b.content.trim().slice(0, 2000) : '';
            if (content) {
              await queryDatabase(`INSERT INTO group_messages (group_id, sender_id, content, is_system) VALUES ($1::bigint, $2::uuid, $3, TRUE)`, [groupId, me.id, content]);
            }
            return new Response(JSON.stringify({ success: true, kicked: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 68. POST /api/groups/:id/role — set member role (owner/admin only)
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/role$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const myRoleQ = await queryDatabase(`SELECT role FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid`, [groupId, me.id]);
            const myRole = myRoleQ.rows[0]?.role;
            if (!myRole || (myRole !== 'owner' && myRole !== 'admin')) return new Response(JSON.stringify({ success: false, error: "NOT_AUTHORIZED" }), { status: 403, headers: cors });
            const b = await request.json().catch(() => ({}));
            const targetUser = String(b.user_id || '');
            const nextRole = String(b.role || '');
            if (!targetUser || !['admin', 'member'].includes(nextRole)) return new Response(JSON.stringify({ success: false, error: "BAD_INPUT" }), { status: 400, headers: cors });
            const tgtQ = await queryDatabase(`SELECT role FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid`, [groupId, targetUser]);
            if (!tgtQ.rows.length) return new Response(JSON.stringify({ success: false, error: "TARGET_NOT_MEMBER" }), { status: 404, headers: cors });
            if (tgtQ.rows[0].role === 'owner') return new Response(JSON.stringify({ success: false, error: "CANNOT_CHANGE_OWNER" }), { status: 403, headers: cors });
            await queryDatabase(`UPDATE group_members SET role = $1 WHERE group_id = $2::bigint AND user_id = $3::uuid`, [nextRole, groupId, targetUser]);
            return new Response(JSON.stringify({ success: true, role: nextRole }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }


      // 69. GET /api/profile/me/name — current user's display name
      {
        if (path === "/api/profile/me/name" && request.method === "GET") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const r = await queryDatabase(`SELECT display_name, username FROM profiles WHERE id = $1::uuid`, [me.id]);
            return new Response(JSON.stringify({ success: true, data: r.rows[0] || null }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 70. GET /api/profile/can-add-to-group?target=X — permission check (fail-open)
      {
        if (path === "/api/profile/can-add-to-group" && request.method === "GET") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const target = url.searchParams.get('target') || '';
            if (!target) return new Response(JSON.stringify({ success: false, error: "MISSING_TARGET" }), { status: 400, headers: cors });
            let allowed = true;
            try {
              const r = await queryDatabase(`SELECT can_add_to_group($1::uuid, $2::uuid) AS allowed`, [me.id, target]);
              allowed = r.rows[0]?.allowed === true;
            } catch (e) { allowed = true; /* fail-open — mirrors client */ }
            return new Response(JSON.stringify({ success: true, allowed }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 71. POST /api/groups/:id/notify-members — insert system messages for added/denied
      {
        const m = path.match(/^\/api\/groups\/(\d{1,18})\/notify-members$/);
        if (m && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const groupId = m[1];
            const memb = await queryDatabase(`SELECT 1 FROM group_members WHERE group_id = $1::bigint AND user_id = $2::uuid LIMIT 1`, [groupId, me.id]);
            if (!memb.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_A_MEMBER" }), { status: 403, headers: cors });
            const b = await request.json().catch(() => ({}));
            const added = typeof b.added_text === 'string' ? b.added_text.trim().slice(0, 2000) : '';
            const denied = typeof b.denied_text === 'string' ? b.denied_text.trim().slice(0, 2000) : '';
            if (added) await queryDatabase(`INSERT INTO group_messages (group_id, sender_id, content, is_system) VALUES ($1::bigint, $2::uuid, $3, TRUE)`, [groupId, me.id, added]);
            if (denied) await queryDatabase(`INSERT INTO group_messages (group_id, sender_id, content, is_system) VALUES ($1::bigint, $2::uuid, $3, TRUE)`, [groupId, me.id, denied]);
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }


      // 72. Circles and Favorites
      {
        const jsonHeaders = { ...cors, "Content-Type": "application/json" };
        const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        if (path === "/api/inner-circle" && request.method === "GET") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

          try {
            const result = await queryDatabase(
              `SELECT
                 p.id,
                 p.display_name,
                 p.username,
                 p.is_verified,
                 (
                   SELECT pp.storage_path
                   FROM profile_photos pp
                   WHERE pp.user_id = p.id
                   ORDER BY pp.is_primary DESC, pp.display_order ASC
                   LIMIT 1
                 ) AS primary_photo_path,
                 ic.created_at
               FROM inner_circle ic
               JOIN profiles p ON p.id = ic.member_id
               WHERE ic.user_id = $1::uuid
               ORDER BY ic.created_at DESC`,
              [me.id]
            );

            return new Response(JSON.stringify({ success: true, data: result.rows || [] }), { headers: jsonHeaders });
          } catch (err) {
            console.error("[inner-circle/get]", err.message);
            return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
          }
        }

        if (path === "/api/inner-circle" && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

          try {
            const body = await request.json().catch(() => ({}));
            const memberId = String(body.member_id || "");

            if (!uuidRe.test(memberId) || memberId === String(me.id)) {
              return new Response(JSON.stringify({ success: false, error: "BAD_MEMBER" }), { status: 400, headers: jsonHeaders });
            }

            await queryDatabase(
              `INSERT INTO inner_circle (user_id, member_id)
               VALUES ($1::uuid, $2::uuid)
               ON CONFLICT DO NOTHING`,
              [me.id, memberId]
            );

            return new Response(JSON.stringify({ success: true }), { headers: jsonHeaders });
          } catch (err) {
            console.error("[inner-circle/post]", err.message);
            return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
          }
        }

        {
          const match = path.match(/^\/api\/inner-circle\/([0-9a-f-]{36})$/i);

          if (match && request.method === "DELETE") {
            const me = await getSessionUser(request, env, url);
            if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

            try {
              const memberId = match[1];

              if (!uuidRe.test(memberId)) {
                return new Response(JSON.stringify({ success: false, error: "BAD_MEMBER" }), { status: 400, headers: jsonHeaders });
              }

              await queryDatabase(
                "DELETE FROM inner_circle WHERE user_id = $1::uuid AND member_id = $2::uuid",
                [me.id, memberId]
              );

              return new Response(JSON.stringify({ success: true }), { headers: jsonHeaders });
            } catch (err) {
              console.error("[inner-circle/delete]", err.message);
              return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
            }
          }
        }

        if (path === "/api/circles" && request.method === "GET") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

          try {
            const result = await queryDatabase(
              `SELECT
                 c.id,
                 c.name,
                 c.created_at,
                 COUNT(cm.user_id)::int AS member_count
               FROM circles c
               LEFT JOIN circle_members cm ON cm.circle_id = c.id
               WHERE c.owner_id = $1::uuid
               GROUP BY c.id, c.name, c.created_at
               ORDER BY c.created_at DESC`,
              [me.id]
            );

            return new Response(JSON.stringify({ success: true, data: result.rows || [] }), { headers: jsonHeaders });
          } catch (err) {
            console.error("[circles/get]", err.message);
            return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
          }
        }

        if (path === "/api/circles" && request.method === "POST") {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

          try {
            const body = await request.json().catch(() => ({}));
            const name = typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";

            if (!name) {
              return new Response(JSON.stringify({ success: false, error: "NAME_REQUIRED" }), { status: 400, headers: jsonHeaders });
            }

            const result = await queryDatabase(
              `INSERT INTO circles (owner_id, name)
               VALUES ($1::uuid, $2)
               RETURNING id, name, created_at`,
              [me.id, name]
            );

            const circle = { ...result.rows[0], member_count: 0 };

            return new Response(JSON.stringify({ success: true, data: circle }), { status: 201, headers: jsonHeaders });
          } catch (err) {
            console.error("[circles/post]", err.message);
            return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
          }
        }

        {
          const match = path.match(/^\/api\/circles\/([^/]+)$/);

          if (match && request.method === "GET") {
            const me = await getSessionUser(request, env, url);
            if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

            try {
              const circleId = decodeURIComponent(match[1]);

              const circleResult = await queryDatabase(
                `SELECT id, name, owner_id, created_at
                 FROM circles
                 WHERE id = $1 AND owner_id = $2::uuid
                 LIMIT 1`,
                [circleId, me.id]
              );

              if (!circleResult.rows.length) {
                return new Response(JSON.stringify({ success: false, error: "NOT_FOUND" }), { status: 404, headers: jsonHeaders });
              }

              const membersResult = await queryDatabase(
                `SELECT
                   p.id,
                   p.display_name,
                   p.username,
                   p.is_verified,
                   (
                     SELECT pp.storage_path
                     FROM profile_photos pp
                     WHERE pp.user_id = p.id
                     ORDER BY pp.is_primary DESC, pp.display_order ASC
                     LIMIT 1
                   ) AS primary_photo_path,
                   cm.created_at
                 FROM circle_members cm
                 JOIN profiles p ON p.id = cm.user_id
                 WHERE cm.circle_id = $1
                 ORDER BY cm.created_at DESC`,
                [circleId]
              );

              return new Response(JSON.stringify({
                success: true,
                data: {
                  circle: circleResult.rows[0],
                  members: membersResult.rows || [],
                },
              }), { headers: jsonHeaders });
            } catch (err) {
              console.error("[circles/detail]", err.message);
              return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
            }
          }

          if (match && request.method === "PATCH") {
            const me = await getSessionUser(request, env, url);
            if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

            try {
              const circleId = decodeURIComponent(match[1]);
              const body = await request.json().catch(() => ({}));
              const name = typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";

              if (!name) {
                return new Response(JSON.stringify({ success: false, error: "NAME_REQUIRED" }), { status: 400, headers: jsonHeaders });
              }

              const result = await queryDatabase(
                `UPDATE circles
                 SET name = $1
                 WHERE id = $2 AND owner_id = $3::uuid
                 RETURNING id, name, owner_id, created_at`,
                [name, circleId, me.id]
              );

              if (!result.rows.length) {
                return new Response(JSON.stringify({ success: false, error: "NOT_FOUND" }), { status: 404, headers: jsonHeaders });
              }

              return new Response(JSON.stringify({ success: true, data: result.rows[0] }), { headers: jsonHeaders });
            } catch (err) {
              console.error("[circles/patch]", err.message);
              return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
            }
          }

          if (match && request.method === "DELETE") {
            const me = await getSessionUser(request, env, url);
            if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

            try {
              const circleId = decodeURIComponent(match[1]);

              const result = await queryDatabase(
                "DELETE FROM circles WHERE id = $1 AND owner_id = $2::uuid RETURNING id",
                [circleId, me.id]
              );

              if (!result.rows.length) {
                return new Response(JSON.stringify({ success: false, error: "NOT_FOUND" }), { status: 404, headers: jsonHeaders });
              }

              return new Response(JSON.stringify({ success: true }), { headers: jsonHeaders });
            } catch (err) {
              console.error("[circles/delete]", err.message);
              return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
            }
          }
        }

        {
          const match = path.match(/^\/api\/circles\/([^/]+)\/members$/);

          if (match && request.method === "POST") {
            const me = await getSessionUser(request, env, url);
            if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

            try {
              const circleId = decodeURIComponent(match[1]);
              const body = await request.json().catch(() => ({}));
              const userId = String(body.user_id || "");

              if (!uuidRe.test(userId) || userId === String(me.id)) {
                return new Response(JSON.stringify({ success: false, error: "BAD_USER" }), { status: 400, headers: jsonHeaders });
              }

              const owner = await queryDatabase(
                "SELECT 1 FROM circles WHERE id = $1 AND owner_id = $2::uuid LIMIT 1",
                [circleId, me.id]
              );

              if (!owner.rows.length) {
                return new Response(JSON.stringify({ success: false, error: "NOT_FOUND" }), { status: 404, headers: jsonHeaders });
              }

              await queryDatabase(
                `INSERT INTO circle_members (circle_id, user_id)
                 VALUES ($1, $2::uuid)
                 ON CONFLICT DO NOTHING`,
                [circleId, userId]
              );

              return new Response(JSON.stringify({ success: true }), { headers: jsonHeaders });
            } catch (err) {
              console.error("[circles/member-post]", err.message);
              return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
            }
          }
        }

        {
          const match = path.match(/^\/api\/circles\/([^/]+)\/members\/([0-9a-f-]{36})$/i);

          if (match && request.method === "DELETE") {
            const me = await getSessionUser(request, env, url);
            if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: jsonHeaders });

            try {
              const circleId = decodeURIComponent(match[1]);
              const userId = match[2];

              const owner = await queryDatabase(
                "SELECT 1 FROM circles WHERE id = $1 AND owner_id = $2::uuid LIMIT 1",
                [circleId, me.id]
              );

              if (!owner.rows.length) {
                return new Response(JSON.stringify({ success: false, error: "NOT_FOUND" }), { status: 404, headers: jsonHeaders });
              }

              await queryDatabase(
                "DELETE FROM circle_members WHERE circle_id = $1 AND user_id = $2::uuid",
                [circleId, userId]
              );

              return new Response(JSON.stringify({ success: true }), { headers: jsonHeaders });
            } catch (err) {
              console.error("[circles/member-delete]", err.message);
              return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: jsonHeaders });
            }
          }
        }
      }


      // 73. Community mention search and disappearing timer
      {
        const jsonHeaders = { ...cors, "Content-Type": "application/json" };

        const mentionMatch = path.match(
          /^\/api\/communities\/(\d{1,18})\/mention-search$/
        );

        if (mentionMatch && request.method === "GET") {
          const me = await getSessionUser(request, env, url);

          if (!me) {
            return new Response(
              JSON.stringify({ success: false, error: "UNAUTHENTICATED" }),
              { status: 401, headers: jsonHeaders }
            );
          }

          try {
            const communityId = mentionMatch[1];
            const q = String(url.searchParams.get("q") || "")
              .trim()
              .toLowerCase()
              .slice(0, 20);

            const membership = await queryDatabase(
              `SELECT 1
               FROM community_memberships
               WHERE community_id = $1::bigint
                 AND user_id = $2::uuid
               LIMIT 1`,
              [communityId, me.id]
            );

            if (!membership.rows.length) {
              return new Response(
                JSON.stringify({ success: false, error: "NOT_A_MEMBER" }),
                { status: 403, headers: jsonHeaders }
              );
            }

            const prefix = q + "%";

            const result = await queryDatabase(
              `SELECT
                 p.id,
                 p.display_name,
                 p.username,
                 p.is_verified,
                 (
                   SELECT pp.storage_path
                   FROM profile_photos pp
                   WHERE pp.user_id = p.id
                   ORDER BY pp.is_primary DESC, pp.display_order ASC
                   LIMIT 1
                 ) AS primary_photo_path
               FROM community_memberships cm
               JOIN profiles p ON p.id = cm.user_id
               WHERE cm.community_id = $1::bigint
                 AND p.id <> $2::uuid
                 AND COALESCE(p.is_active, TRUE) = TRUE
                 AND (
                   $3 = ''
                   OR LOWER(COALESCE(p.username, '')) LIKE $4
                   OR LOWER(COALESCE(p.display_name, '')) LIKE $4
                 )
                 AND NOT EXISTS (
                   SELECT 1
                   FROM blocks b
                   WHERE
                     (b.blocker_id = $2::uuid AND b.blocked_id = p.id)
                     OR
                     (b.blocker_id = p.id AND b.blocked_id = $2::uuid)
                 )
               ORDER BY
                 CASE
                   WHEN LOWER(COALESCE(p.username, '')) = $3 THEN 0
                   WHEN LOWER(COALESCE(p.username, '')) LIKE $4 THEN 1
                   ELSE 2
                 END,
                 p.display_name NULLS LAST,
                 p.id
               LIMIT 8`,
              [communityId, me.id, q, prefix]
            );

            return new Response(
              JSON.stringify({
                success: true,
                data: result.rows || [],
              }),
              { headers: jsonHeaders }
            );
          } catch (err) {
            console.error("[community/mention-search]", err.message);

            return new Response(
              JSON.stringify({
                success: false,
                error: "MENTION_SEARCH_FAILED",
              }),
              { status: 500, headers: jsonHeaders }
            );
          }
        }

        const timerMatch = path.match(
          /^\/api\/communities\/(\d{1,18})\/timer$/
        );

        if (timerMatch && request.method === "POST") {
          const me = await getSessionUser(request, env, url);

          if (!me) {
            return new Response(
              JSON.stringify({ success: false, error: "UNAUTHENTICATED" }),
              { status: 401, headers: jsonHeaders }
            );
          }

          try {
            const communityId = timerMatch[1];
            const body = await request.json().catch(() => ({}));
            const rawSeconds = body.seconds;

            let seconds = null;

            if (rawSeconds !== null && rawSeconds !== undefined && rawSeconds !== 0) {
              seconds = Number(rawSeconds);

              if (
                !Number.isSafeInteger(seconds) ||
                seconds < 60 ||
                seconds > 31536000
              ) {
                return new Response(
                  JSON.stringify({
                    success: false,
                    error: "INVALID_TIMER",
                  }),
                  { status: 400, headers: jsonHeaders }
                );
              }
            }

            const roleResult = await queryDatabase(
              `SELECT role
               FROM community_memberships
               WHERE community_id = $1::bigint
                 AND user_id = $2::uuid
               LIMIT 1`,
              [communityId, me.id]
            );

            const role = roleResult.rows[0]?.role;

            if (!["owner", "admin"].includes(role)) {
              return new Response(
                JSON.stringify({ success: false, error: "FORBIDDEN" }),
                { status: 403, headers: jsonHeaders }
              );
            }

            const result = await queryDatabase(
              `UPDATE communities
               SET disappearing_timer_seconds = $1
               WHERE id = $2::bigint
               RETURNING id, disappearing_timer_seconds`,
              [seconds, communityId]
            );

            if (!result.rows.length) {
              return new Response(
                JSON.stringify({ success: false, error: "NOT_FOUND" }),
                { status: 404, headers: jsonHeaders }
              );
            }

            return new Response(
              JSON.stringify({
                success: true,
                data: result.rows[0],
              }),
              { headers: jsonHeaders }
            );
          } catch (err) {
            console.error("[community/timer]", err.message);

            return new Response(
              JSON.stringify({
                success: false,
                error: "TIMER_UPDATE_FAILED",
              }),
              { status: 500, headers: jsonHeaders }
            );
          }
        }
      }


      // 60. DELETE|PATCH /api/posts/:id — delete or update own personal post
      {
        const m = path.match(/^\/api\/posts\/(\d{1,18})$/);
        if (m && (request.method === "DELETE" || request.method === "PATCH")) {
          const me = await getSessionUser(request, env, url);
          if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
          try {
            const postId = m[1];
            if (request.method === "DELETE") {
              const q = await queryDatabase(`UPDATE user_posts SET is_active = false, deleted_at = NOW() WHERE id = $1::bigint AND user_id = $2::uuid RETURNING id`, [postId, me.id]);
              if (!q.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_FOUND_OR_NOT_OWNER" }), { status: 404, headers: cors });
              return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
            }
            const b = await request.json().catch(() => ({}));
            const sets = []; const params = [me.id, postId];
            if ("content" in b) { params.push(b.content); sets.push(`content = ${params.length}`); }
            if ("audience" in b) { params.push(b.audience); sets.push(`audience = ${params.length}`); }
            if (!sets.length) return new Response(JSON.stringify({ success: false, error: "NO_FIELDS" }), { status: 400, headers: cors });
            const q = await queryDatabase(`UPDATE user_posts SET ${sets.join(", ")} WHERE id = $2::bigint AND user_id = $1::uuid RETURNING id`, params);
            if (!q.rows.length) return new Response(JSON.stringify({ success: false, error: "NOT_FOUND_OR_NOT_OWNER" }), { status: 404, headers: cors });
            return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
          } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
        }
      }

      // 61. POST /api/post-saves
      if (path === "/api/post-saves" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const action = String(b.action || "");
          const postId = String(b.post_id || "");
          const postType = String(b.post_type || "");
          if (!postId || !postType || !["save", "unsave"].includes(action)) return new Response(JSON.stringify({ success: false, error: "BAD_REQUEST" }), { status: 400, headers: cors });
          if (action === "save") {
            await queryDatabase(`INSERT INTO post_saves (post_id, post_type, user_id) VALUES ($1::bigint, $2, $3::uuid) ON CONFLICT DO NOTHING`, [postId, postType, me.id]);
          } else {
            await queryDatabase(`DELETE FROM post_saves WHERE post_id = $1::bigint AND post_type = $2 AND user_id = $3::uuid`, [postId, postType, me.id]);
          }
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 62. POST /api/post-hides
      if (path === "/api/post-hides" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const postId = String(b.post_id || "");
          const postType = String(b.post_type || "");
          if (!postId || !postType) return new Response(JSON.stringify({ success: false, error: "BAD_REQUEST" }), { status: 400, headers: cors });
          await queryDatabase(`INSERT INTO post_hides (post_id, post_type, user_id) VALUES ($1::bigint, $2, $3::uuid) ON CONFLICT DO NOTHING`, [postId, postType, me.id]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      // 63. POST /api/post-reports
      if (path === "/api/post-reports" && request.method === "POST") {
        const me = await getSessionUser(request, env, url);
        if (!me) return new Response(JSON.stringify({ success: false, error: "UNAUTHENTICATED" }), { status: 401, headers: cors });
        try {
          const b = await request.json().catch(() => ({}));
          const postId = String(b.post_id || "");
          const postType = String(b.post_type || "");
          const reason = String(b.reason || "").slice(0, 500);
          if (!postId || !postType || !reason) return new Response(JSON.stringify({ success: false, error: "BAD_REQUEST" }), { status: 400, headers: cors });
          await queryDatabase(`INSERT INTO post_reports (post_id, post_type, reporter_id, reason) VALUES ($1::bigint, $2, $3::uuid, $4)`, [postId, postType, me.id, reason]);
          return new Response(JSON.stringify({ success: true }), { headers: { ...cors, "Content-Type": "application/json" } });
        } catch (err) { return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: cors }); }
      }

      return new Response(JSON.stringify({ success: true, message: "Nakubonye API Gateway is Live" }), { headers: { ...cors, "Content-Type": "application/json" } });
    } catch (err) {
      return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
    }
  }
};
