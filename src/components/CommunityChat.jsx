import { API_BASE_URL, uploadMedia } from '../lib/api';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Timer, Search, Send, Sparkles, Paperclip, Camera, X , Mic, Square , Pin , MoreVertical , Eraser , Bell, BellOff , Flag, Trash2} from 'lucide-react'
import { supabase } from '../lib/supabase'
import { loadBlockedIds } from "../lib/blocks"
import { useAuth } from '../lib/auth'
import { Capacitor } from '@capacitor/core'
import { Camera as NativeCamera, CameraResultType, CameraSource } from '@capacitor/camera'
import { publicPhotoUrl } from '../lib/photo'
import { tap } from '../lib/haptic'
import Linkify from './chat/Linkify'
import EmojiPicker from './chat/EmojiPicker'
import ImageLightbox from './chat/ImageLightbox'
import MessageActionsSheet from './MessageActionsSheet'
import ChatSearchSheet from './ChatSearchSheet'
import PollComposer from './PollComposer'
import ForwardPicker from './ForwardPicker'
import ReportModal from './ReportModal'
import AudioBubble from './chat/AudioBubble'
import PollMessage from './PollMessage'
import { useVoiceRecorder } from './chat/useVoiceRecorder'
import DocBubble from './chat/DocBubble'

// P3 Helper
function genIdemKey() {
  return typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2) + Date.now().toString(36);
}
async function fetchWithRetry(url, options, maxRetries = 2) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      if (res.status === 429) throw new Error("Rate limited");
    } catch (e) {
      if (i === maxRetries - 1) throw e;
      await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
  }
}

const TIMER_OPTIONS = [
  { value: null,   label: "Off",      sub: "Messages stay forever" },
  { value: 300,    label: "5 minutes" },
  { value: 3600,   label: "1 hour" },
  { value: 86400,  label: "24 hours" },
  { value: 604800, label: "7 days" },
]

const UNSEND_WINDOW_MS = 3600000

function isWithinUnsendWindow(createdAt) {
  if (!createdAt) return false
  return Date.now() - new Date(createdAt).getTime() < UNSEND_WINDOW_MS
}

export default function CommunityChat({ communityId, isMember, communityName }) {
  const nav = useNavigate()
  const { session } = useAuth()

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [messages, setMessages] = useState([])
  const [lastSeenId, setLastSeenId] = useState(null)
  const [profiles, setProfiles] = useState(new Map())
  const [photos, setPhotos] = useState(new Map())
  const [text, setText] = useState('')
  const [showTypingIndicator, setShowTypingIndicator] = useState(true)
  const [mentionResults, setMentionResults] = useState([])
  const [mentionQuery, setMentionQuery] = useState(null)
  const [sending, setSending] = useState(false)
  const [emojiOpen, setEmojiOpen] = useState(false)
  const [attachment, setAttachment] = useState(null)
  const [attachmentPreview, setAttachmentPreview] = useState("")
  const [attachMenuOpen, setAttachMenuOpen] = useState(false)
  const docInputRef = useRef(null)
  const [pollComposerOpen, setPollComposerOpen] = useState(false)
  const [lightboxUrl, setLightboxUrl] = useState(null)
  const voice = useVoiceRecorder({ maxSeconds: 300 })
  const [replyingTo, setReplyingTo] = useState(null)
  const [reactions, setReactions] = useState({})
  const [actionsForMsg, setActionsForMsg] = useState(null)
  const [reactionPickerFor, setReactionPickerFor] = useState(null)
  const [heartBurstId, setHeartBurstId] = useState(null)
  const [pinnedMsg, setPinnedMsg] = useState(null)
  const [clearedAt, setClearedAt] = useState(null)
  const [isMuted, setIsMuted] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [disappearingTimer, setDisappearingTimer] = useState(null)
  const [viewOnce, setViewOnce] = useState(false)
  const [viewOnceActive, setViewOnceActive] = useState(null)
  const [timerSheetOpen, setTimerSheetOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [reportOpen, setReportOpen] = useState(false)
  const [forwardingMsg, setForwardingMsg] = useState(null)
  const [typers, setTypers] = useState({})
  const typingChannelRef = useRef(null)
  const typingTimeoutRef = useRef(null)
  const longPressTimer = useRef(null)
  const swipeRef = useRef({ id: null, startX: 0, dx: 0, active: false })
  const [swipeState, setSwipeState] = useState({ id: null, dx: 0 })
  const lastTapRef = useRef({ id: null, time: 0 })

  const scrollRef = useRef(null)
  const fileInputRef = useRef(null)
  const cameraInputRef = useRef(null)
  const myId = session?.user?.id

  const load = useCallback(async () => {
    if (!myId || !communityId) return
    setLoading(true); setError('')

    const [clearRes, muteRes, communityRes] = await Promise.all([
      fetch(`${API_BASE_URL}/api/community/state?communityId=${communityId}&myId=${myId}`).then(r => r.json()).then(d => ({ data: { cleared_at: d.data?.clearedAt } })),
      fetch(`${API_BASE_URL}/api/community/state?communityId=${communityId}&myId=${myId}`).then(r => r.json()).then(d => ({ data: d.data?.isMuted ? { community_id: communityId } : null })),
      fetch(`${API_BASE_URL}/api/community/state?communityId=${communityId}&myId=${myId}`).then(r => r.json()).then(d => ({ data: { disappearing_timer_seconds: d.data?.timerSeconds } })),
    ])
    setClearedAt(clearRes.data?.cleared_at || null)
    setIsMuted(!!muteRes.data)
    setDisappearingTimer(communityRes.data?.disappearing_timer_seconds || null)

    // META-SCALE: Fetch from Cloudflare API
    let rows = [];
    try {
      const res = await fetch(`https://nakubonye.bernestart.workers.dev/api/community/messages?communityId=${communityId}`);
      const json = await res.json();
      if (json.success) rows = json.data;
    } catch (err) {
      console.error("Failed to load messages", err);
    }

    const list = rows || [];
    const __now = Date.now()
    setMessages(list.filter((m) => !m.expires_at || new Date(m.expires_at).getTime() > __now))

    const ids = [...new Set(list.map((r) => r.sender_id))]
    if (ids.length > 0) {
      const { data: profs } = await supabase
        .from('profiles')
        .select('id, display_name, username, is_verified')
        .in('id', ids)
      const pMap = new Map()
      ;(profs || []).forEach((p) => pMap.set(p.id, p))
      setProfiles(pMap)

      const { data: photoRows } = await supabase
        .from('profile_photos')
        .select('user_id, storage_path, is_primary, display_order')
        .in('user_id', ids)
        .order('is_primary', { ascending: false })
        .order('display_order', { ascending: true })
      const phMap = new Map()
      ;(photoRows || []).forEach((p) => {
        if (!phMap.has(p.user_id)) phMap.set(p.user_id, p.storage_path)
      })
      setPhotos(phMap)
    }

    setLoading(false)
  }, [myId, communityId])

  useEffect(() => { load() }, [load])

  // Live-remove expired messages
  useEffect(() => {
    if (!messages.length) return
    const t = setInterval(() => {
      const now = Date.now()
      setMessages((cur) => {
        const next = cur.filter((m) => !m.expires_at || new Date(m.expires_at).getTime() > now)
        return next.length === cur.length ? cur : next
      })
    }, 15000)
    return () => clearInterval(t)
  }, [messages.length])

  // @mention autocomplete
  useEffect(() => {
    const currentText = text || ""
    const match = currentText.match(/@([a-z0-9_]{0,20})$/i)

    if (!match || !communityId) {
      setMentionQuery(null)
      setMentionResults([])
      return
    }

    const q = match[1].toLowerCase()
    setMentionQuery(q)

    let cancelled = false

    const timer = setTimeout(async () => {
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/communities/${encodeURIComponent(communityId)}/mention-search?q=${encodeURIComponent(q)}`
        )
        const body = await response.json()

        if (!response.ok || body.success === false) {
          throw new Error(body.error || "MENTION_SEARCH_FAILED")
        }

        if (!cancelled) {
          setMentionResults(
            Array.isArray(body.data) ? body.data.slice(0, 8) : []
          )
        }
      } catch (error) {
        console.warn("mention lookup failed", error)
        if (!cancelled) setMentionResults([])
      }
    }, 200)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [text, communityId])

  // Read last-seen id for this community from localStorage
  useEffect(() => {
    if (!communityId) return
    const stored = localStorage.getItem('cc_last_seen_' + communityId)
    setLastSeenId(stored ? Number(stored) : null)
  }, [communityId])

  // Persist newest message id after load so next visit does not show divider
  useEffect(() => {
    if (!communityId || messages.length === 0) return
    const newest = messages[messages.length - 1]
    if (newest?.id) localStorage.setItem('cc_last_seen_' + communityId, String(newest.id))
  }, [messages, communityId])

  // Realtime
  useEffect(() => {
    if (!communityId) return
    // META-SCALE: Cloudflare WebSocket Connection
    const ws = new WebSocket(`wss://nakubonye.bernestart.workers.dev/api/ws/${communityId}?token=${encodeURIComponent(localStorage.getItem("auth_token") || "")}`);

    ws.onmessage = (event) => {
      try {
        const newMsg = JSON.parse(event.data);
        setMessages((cur) => {
          if (cur.find(m => m.id === newMsg.id)) return cur;
          return [...cur, newMsg];
        });
      } catch (e) { console.error("WS parse error", e); }
    };

    return () => { ws.close(); }
  }, [communityId])

  // Auto-scroll on new messages
  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length])

  // Load reactions for the loaded messages
  useEffect(() => {
    if (!messages.length) return
    const ids = messages.map((m) => m.id)
    ;(async () => {
      const { data } = await supabase
        .from("community_message_reactions")
        .select("message_id, user_id, reaction")
        .in("message_id", ids)
      const byMsg = {}
      ;(data || []).forEach((r) => {
        byMsg[r.message_id] = byMsg[r.message_id] || []
        byMsg[r.message_id].push({ user_id: r.user_id, reaction: r.reaction })
      })
      setReactions(byMsg)
    })()
  }, [messages])

  // Load + realtime pinned message
  useEffect(() => {
    if (!communityId) return
    let cancelled = false
    const fetchPinned = async () => {
      const { data: pin } = await supabase
        .from("community_pinned_messages")
        .select("message_id, pinned_by")
        .eq("community_id", communityId)
        .maybeSingle()
      if (cancelled) return
      if (!pin) { setPinnedMsg(null); return }
      const { data: msg } = await supabase
        .from("community_messages")
        .select("id, sender_id, content, media_url, media_type, deleted_at")
        .eq("id", pin.message_id)
        .maybeSingle()
      if (cancelled) return
      setPinnedMsg(msg ? { ...msg, pinned_by: pin.pinned_by } : null)
    }
    fetchPinned()
    const ch = supabase
      .channel("cpinned-" + communityId)
      .on("postgres_changes", { event: "*", schema: "public", table: "community_pinned_messages", filter: "community_id=eq." + communityId }, fetchPinned)
      .subscribe()
    return () => { cancelled = true; supabase.removeChannel(ch) }
  }, [communityId])

  // Typing broadcast channel
  useEffect(() => {
    if (!communityId || !myId) return
    const typingInterval = setInterval(async () => {
      try { const res = await fetch(`${API_BASE_URL}/api/typing/check?roomId=${communityId}&userId=${myId}`); const d = await res.json(); setOtherTyping(d.isTyping || false); } catch (e) {}
    }, 2000);
    return () => { clearInterval(typingInterval); typingChannelRef.current = null }
  }, [communityId, myId])

  // Auto-expire typers after 3s
  useEffect(() => {
    const int = setInterval(() => {
      setTypers((prev) => {
        const now = Date.now()
        const next = {}
        let changed = false
        for (const [uid, ts] of Object.entries(prev)) {
          if (now - ts < 3000) next[uid] = ts
          else changed = true
        }
        return changed ? next : prev
      })
    }, 1500)
    return () => clearInterval(int)
  }, [])

  function notifyTyping(value) {
    if (!showTypingIndicator) return
    const ch = typingChannelRef.current
    if (!ch) return
    ch.send({ type: "broadcast", event: "typing", payload: { user_id: myId, typing: value.trim().length > 0 } })
    clearTimeout(typingTimeoutRef.current)
    if (value.trim().length > 0) {
      typingTimeoutRef.current = setTimeout(() => {
        ch.send({ type: "broadcast", event: "typing", payload: { user_id: myId, typing: false } })
      }, 1500)
    }
  }

  async function pickDocument(e) {
    const file = e.target.files?.[0]; if (!file) return
    if (file.size > 15 * 1024 * 1024) { setError("File too large"); return }
    setSending(true)
    // META-SCALE: Upload to Telegram and save to Neon
    let fileId = "";
    try {
      fileId = await uploadMedia(file);
    } catch (upErr) {
      setError(upErr.message); setSending(false); return;
    }
    
    const payload = { 
      communityId, 
      senderId: myId, 
      content: '', 
      mediaUrl: fileId, 
      mediaType: file.type, 
      mediaName: file.name 
    };
    
    try {
      const res = await fetch("https://nakubonye.bernestart.workers.dev/api/community/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const json = await res.json();
      if (json.success && json.data) {
        setMessages(cur => [...cur, json.data]);
      } else {
        setError(json.error || "Failed to send");
      }
    } catch (err) {
      setError(err.message);
    }
    setSending(false); setReplyingTo(null); if (docInputRef.current) docInputRef.current.value = ''
  }

  function pickAttachment(e) {
    const f = e.target.files?.[0]
    if (!f) return
    if (!f.type.startsWith("image/")) { setError("Only images supported"); e.target.value = ""; return }
    if (f.size > 8 * 1024 * 1024) { setError("Image must be under 8 MB"); e.target.value = ""; return }
    setAttachment(f); setAttachmentPreview(URL.createObjectURL(f)); setError("")
  }

  async function pickFromNativeCamera() {
    if (!Capacitor.isNativePlatform()) { cameraInputRef.current?.click(); return }
    try {
      const shot = await NativeCamera.getPhoto({ quality: 90, resultType: CameraResultType.Uri, source: CameraSource.Camera })
      const res = await fetch(shot.webPath)
      const blob = await res.blob()
      const ext = (shot.format || "jpeg").toLowerCase()
      const file = new File([blob], "cam-" + Date.now() + "." + ext, { type: blob.type })
      if (!file.type.startsWith("image/")) { setError("Only images supported"); return }
      if (file.size > 8 * 1024 * 1024) { setError("Image must be under 8 MB"); return }
      setAttachment(file); setAttachmentPreview(URL.createObjectURL(file)); setError("")
    } catch (e) { if (e && e.message && !/cancel/i.test(e.message)) console.warn(e) }
  }

  function clearAttachment() {
    if (attachmentPreview) URL.revokeObjectURL(attachmentPreview)
    setAttachment(null); setAttachmentPreview("")
    if (fileInputRef.current) fileInputRef.current.value = ""
    if (cameraInputRef.current) cameraInputRef.current.value = ""
  }

  async function sendVoice() {
    if (!myId || !voice.recording) return
    const result = await voice.stop(true)
    if (!result?.blob) return
    if (result.seconds < 1) { setError("Recording too short"); return }
    if (result.blob.size > 10 * 1024 * 1024) { setError("Voice note too long"); return }

    setSending(true)
    const ext = result.mimeType?.includes("mp4") ? "mp4" : "webm";
    const path = await uploadMedia(attachment);
    if (!path) { setError("Upload failed"); return; }
    const pub = { publicUrl: path };
        // META-SCALE: Upload Voice to Telegram & Save to Neon
        let fileId = "";
        try { fileId = await uploadMedia(result.blob); } catch (uploadErr) { setSending(false); setError(uploadErr.message); return; }
        const voicePayload = { communityId, senderId: myId, content: "", mediaUrl: fileId, mediaType: result.mimeType, mediaName: "Voice · " + result.seconds + "s", voiceDuration: result.seconds };
        try {
          const res = await fetch("https://nakubonye.bernestart.workers.dev/api/community/messages", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(voicePayload)
          });
          const json = await res.json();
          if (json.success && json.data) {
            setMessages((cur) => cur.some((x) => x.id === json.data.id) ? cur : [...cur, json.data]);
          } else { setError(json.error || "Failed to send voice"); }
        } catch (err) { setError(err.message); }
        setSending(false);
  }

  async function startVoice() {
    tap("medium")
    const ok = await voice.start()
    if (!ok) setError("Microphone access denied")
  }

  async function cancelVoice() {
    tap("light")
    await voice.stop(false)
  }

  async function sendPoll(poll) {
    if (!myId || !communityId) return
    tap('light')
    const payload = {
      community_id: communityId,
      sender_id: myId,
      content: poll.question || "",
      metadata: { poll },
    }
    if (disappearingTimer) payload.expires_at = new Date(Date.now() + disappearingTimer * 1000).toISOString()
        // META-SCALE: Save Poll to Neon via Cloudflare
        try {
          const res = await fetch("https://nakubonye.bernestart.workers.dev/api/community/messages", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ communityId: payload.community_id, senderId: payload.sender_id, content: payload.content, metadata: payload.metadata })
          });
          const json = await res.json();
          if (json.success && json.data) {
            setMessages((cur) => cur.some((x) => x.id === json.data.id) ? cur : [...cur, json.data]);
          } else { setError(json.error || "Failed to send poll"); }
        } catch (err) { setError(err.message); }
    if (!err && inserted) {
      setMessages((cur) => cur.some((x) => x.id === inserted.id) ? cur : [...cur, inserted])
    }
  }

  async function send() {
    const body = text.trim()
    if ((!body && !attachment) || sending || !myId) return

    setSending(true); tap('light')

    let mediaUrl = null, mediaType = null, mediaName = null
    if (attachment) {
      try {
        // META-SCALE: Upload attachment to Telegram
        mediaUrl = await uploadMedia(attachment);
        mediaType = attachment.type;
        mediaName = attachment.name;
      } catch (upErr) {
        setSending(false); setError(upErr.message); return;
      }
    }

    setText(""); const bodyToSend = body; clearAttachment()
    
    // P4: Optimistic UI
    const tempId = 'temp-' + Date.now();
    const optimisticMsg = { 
      id: tempId, 
      sender_id: myId, 
      content: bodyToSend || "", 
      media_url: mediaUrl, 
      media_type: mediaType, 
      media_name: mediaName, 
      reply_to_id: replyingTo?.id,
      created_at: new Date().toISOString(),
      _optimistic: true 
    };
    setMessages((cur) => [...cur, optimisticMsg]);

    try {
      const res = await fetchWithRetry("https://nakubonye.bernestart.workers.dev/api/community/messages", {
        method: "POST",
        headers: { 
          "Content-Type": "application/json",
          "X-Idempotency-Key": genIdemKey()
        },
        body: JSON.stringify({
          communityId: communityId,
          content: bodyToSend || "",
          mediaUrl: mediaUrl,
          mediaType: mediaType,
          mediaName: mediaName,
          replyToId: replyingTo?.id
        })
      });
      const json = await res.json();
      if (json.success && json.data) {
        setMessages((cur) => cur.map((m) => m.id === tempId ? json.data : m));
      } else {
        throw new Error(json.error || "Failed to send message");
      }
    } catch (err) {
      // Rollback
      setMessages((cur) => cur.filter((m) => m.id !== tempId));
      setError(err.message); setText(body);
    }
    
    setReplyingTo(null)
    setSending(false)
  }
      

  async function highlightMessage(messageId) {
    if (!confirm('Highlight this message for 24 hours? Costs 25 coins.')) return
    tap('medium')
    setError('')
    const res = await fetch(`${API_BASE_URL}/api/community/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'highlight', messageId, communityId, userId: myId }) }).then(r => r.json());
    const err = res.success ? null : { message: res.error };
    if (err) {
      if (/insufficient/i.test(err.message)) setError('Not enough coins. Get more in Wallet.')
      else if (/already highlighted/i.test(err.message)) setError('This message is already highlighted.')
      else if (/sender/i.test(err.message)) setError('Only you can highlight your own messages.')
      else setError(err.message)
      return
    }
    load()
  }

  async function toggleReaction(messageId, emoji) {
    if (!myId) return
    tap("light")
    const current = (reactions[messageId] || []).find((r) => r.user_id === myId)
    if (current?.reaction === emoji) {
      await fetch(`${API_BASE_URL}/api/community/reactions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "remove", messageId, userId: myId }) })
    } else if (current) {
      await fetch(`${API_BASE_URL}/api/community/reactions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "update", messageId, userId: myId, reaction: emoji }) })
    } else {
      await fetch(`${API_BASE_URL}/api/community/reactions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "insert", messageId, userId: myId, reaction: emoji }) })
    }
    setReactionPickerFor(null)
    // Refetch reactions for this message
    const { data } = await fetch(`${API_BASE_URL}/api/community/reactions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "get", messageId }) }).then(r => r.json())
    setReactions((prev) => {
      const next = { ...prev }
      next[messageId] = (data || []).map((r) => ({ user_id: r.user_id, reaction: r.reaction }))
      return next
    })
  }

  async function markViewOnceOpened(m) {
    if (!m || !myId) return
    const already = Array.isArray(m.viewed_by) && m.viewed_by.includes(myId)
    if (already) return
    const nextViewedBy = Array.isArray(m.viewed_by) ? [...m.viewed_by, myId] : [myId]
    setMessages((cur) => cur.map((x) => x.id === m.id ? { ...x, viewed_by: nextViewedBy } : x))
    try { await fetch(`${API_BASE_URL}/api/community/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'view_once', messageId: m.id, viewedBy: nextViewedBy, communityId, userId: myId }) }); } catch (e) {}
  }

  async function deleteMessage(messageId) {
    const target = messages.find((m) => m.id === messageId)
    if (!target) return
    if (target.sender_id !== myId) return
    if (!isWithinUnsendWindow(target.created_at)) {
      setError("This message is too old to unsend")
      return
    }
    if (!confirm("Unsend this message for everyone? This cannot be undone.")) return
    tap("light")
    const { error } = await supabase
      .from("community_messages")
      .update({ deleted_at: new Date().toISOString(), content: "", media_url: null })
      .eq("id", messageId)
      .eq("sender_id", myId)
    if (error) { setError(error.message); return }
    setMessages((cur) => cur.map((m) => m.id === messageId ? { ...m, deleted_at: new Date().toISOString(), content: "", media_url: null } : m))
  }

  function onMsgPressStart(m, e) {
    if (e?.touches?.[0]) {
      swipeRef.current = { id: m.id, startX: e.touches[0].clientX, dx: 0, active: false }
    }
    longPressTimer.current = setTimeout(() => {
      tap("medium")
      setActionsForMsg(m)
    }, 450)
  }

  function onMsgPressEnd() {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }

  function onRowTouchMove(e) {
    const sw = swipeRef.current
    if (!sw.id) return
    const dx = e.touches[0].clientX - sw.startX
    if (!sw.active && dx > 8) {
      sw.active = true
      if (longPressTimer.current) {
        clearTimeout(longPressTimer.current)
        longPressTimer.current = null
      }
    }
    if (sw.active) {
      sw.dx = Math.min(dx * 0.45, 64)
      setSwipeState({ id: sw.id, dx: sw.dx })
    }
  }

  function onRowSwipeEnd(m) {
    const sw = swipeRef.current
    const triggered = sw.active && sw.dx >= 64
    const wasSwipe = sw.active
    swipeRef.current = { id: null, startX: 0, dx: 0, active: false }
    setSwipeState({ id: null, dx: 0 })
    if (triggered) {
      tap("light")
      setReplyingTo(m)
    } else if (!wasSwipe) {
      onMsgPressEnd()
    }
  }

  function onRowTap(m) {
    const now = Date.now()
    const last = lastTapRef.current
    const isDouble = last.id === m.id && (now - last.time) < 300
    if (isDouble) {
      lastTapRef.current = { id: null, time: 0 }
      tap("medium")
      toggleReaction(m.id, "❤️")
      setHeartBurstId(m.id)
      setTimeout(() => setHeartBurstId((cur) => cur === m.id ? null : cur), 900)
      return
    }
    lastTapRef.current = { id: m.id, time: now }
  }

  async function togglePin(message) {
    if (!communityId || !myId) return
    tap("light")
    if (pinnedMsg?.id === message.id) {
      await fetch(`${API_BASE_URL}/api/community/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "unpin", communityId, userId: myId }) })
      setPinnedMsg(null)
    } else {
      await fetch(`${API_BASE_URL}/api/community/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "pin", communityId, userId: myId, pinData: { messageId } }) })
      setPinnedMsg({ ...message, pinned_by: myId })
    }
  }

  async function clearChat() {
    if (!communityId || !myId) return
    if (!confirm("Clear this chat? Messages will be hidden for you only.")) return
    tap("light")
    const now = new Date().toISOString()
    await fetch(`${API_BASE_URL}/api/community/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "clear", communityId, userId: myId }) })
    setClearedAt(now)
  }

  async function toggleMute() {
    if (!communityId || !myId) return
    tap("light")
    if (isMuted) {
      await fetch(`${API_BASE_URL}/api/community/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "unmute", communityId, userId: myId }) });
      setIsMuted(false)
    } else {
      await fetch(`${API_BASE_URL}/api/community/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "mute", communityId, userId: myId }) });
      setIsMuted(true)
    }
  }

  if (!isMember) {
    return (
      <div className="text-center py-12">
        <div className="w-14 h-14 rounded-full bg-white/[0.04] border border-white/8 grid place-items-center mx-auto mb-4">
          <Send size={22} strokeWidth={1.8} className="text-muted" />
        </div>
        <p className="text-cream font-semibold text-[14.5px] mb-1">Join to chat</p>
        <p className="text-muted text-[12.5px]">Only members can send messages here.</p>
      </div>
    )
  }


  const firstUnreadIdx = (() => {
    if (lastSeenId == null) return -1
    for (let k = 0; k < messages.length; k++) {
      const m = messages[k]
      if (m.id > lastSeenId && m.sender_id !== myId) return k
    }
    return -1
  })()

  const visibleMessages = clearedAt
    ? messages.filter((m) => new Date(m.created_at) > new Date(clearedAt))
    : messages

  return (
    <div className="flex flex-col" style={{ minHeight: '400px' }}>
      <div className="flex items-center justify-between mb-2 pb-2 border-b border-white/8">
        <p className="text-cream font-bold text-[13.5px] truncate">
          {(() => {
            const list = Object.keys(typers)
            if (list.length === 0) return communityName ? communityName + " · Chat" : "Chat"
            const names = list.map((uid) => {
              const p = profiles.get(uid)
              return p?.display_name || p?.username || "Someone"
            }).slice(0, 2)
            if (names.length === 1) return names[0] + " is typing…"
            return names.join(", ") + " are typing…"
          })()}
        </p>
        <button className={voice.recording ? 'hidden' : ''} 
          onClick={() => { tap("light"); setSearchOpen(true) }}
          className="w-8 h-8 rounded-full grid place-items-center text-muted shrink-0"
          aria-label="Search in chat"
        >
          <Search size={18} />
        </button>

        <button
          onClick={() => { tap("light"); setMenuOpen(true) }}
          className="w-8 h-8 rounded-full grid place-items-center text-muted shrink-0"
          aria-label="Chat menu"
        >
          <MoreVertical size={18} />
        </button>
      </div>

      {searchOpen && (
        <ChatSearchSheet
          source="community"
          targetId={communityId}
          onClose={() => setSearchOpen(false)}
        />
      )}

      {viewOnceActive && (
        <div
          className="fixed inset-0 z-[600] bg-black flex items-center justify-center"
          onClick={() => { const m = viewOnceActive; setViewOnceActive(null); markViewOnceOpened(m) }}
        >
          <div className="absolute top-4 right-4 z-10 px-3 h-8 rounded-full bg-white/15 text-white text-[12px] font-bold flex items-center gap-1.5">
            <span>1</span><span>View once</span>
          </div>
          {viewOnceActive.media_type?.startsWith("image/") ? (
            <img src={viewOnceActive.media_url} alt="" className="max-w-full max-h-full object-contain" onClick={(e) => e.stopPropagation()} />
          ) : viewOnceActive.media_type?.startsWith("audio/") ? (
            <div onClick={(e) => e.stopPropagation()} className="p-6">
              <AudioBubble src={viewOnceActive.media_url} mine={false} />
              <p className="text-muted text-[12.5px] text-center mt-4">Tap anywhere to close</p>
            </div>
          ) : null}
        </div>
      )}

      {menuOpen && (
        <div className="fixed inset-0 z-[500] flex items-end" onClick={() => setMenuOpen(false)}>
          <div className="absolute inset-0 bg-black/60" />
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-[480px] mx-auto bg-[#0B0B14] rounded-t-[24px] border-t border-white/10 p-5 flex flex-col gap-2"
            style={{ paddingBottom: "max(20px, var(--safe-bottom, 8px))" }}
          >
            <div className="w-10 h-1 rounded-full bg-white/20 mx-auto mb-2" />
            <button
              onClick={() => { setMenuOpen(false); toggleMute() }}
              className="w-full flex items-center gap-4 px-4 py-3.5 border-b border-white/6 text-left text-cream active:bg-white/[0.03]"
            >
              {isMuted ? <Bell size={18} /> : <BellOff size={18} />}
              <span className="font-semibold text-[14px]">{isMuted ? "Unmute notifications" : "Mute notifications"}</span>
            </button>
            <button
              onClick={() => { setMenuOpen(false); clearChat() }}
              className="w-full flex items-center gap-4 px-4 py-3.5 border-b border-white/6 text-left text-cream active:bg-white/[0.03]"
            >
              <Eraser size={18} />
              <span className="font-semibold text-[14px]">Clear chat</span>
            </button>
            <button
              onClick={() => { setMenuOpen(false); setTimerSheetOpen(true) }}
              className="w-full flex items-center gap-4 px-4 py-3.5 border-b border-white/6 text-left text-cream active:bg-white/[0.03]"
            >
              <Timer size={18} />
              <span className="font-semibold text-[14px]">
                {disappearingTimer
                  ? `Disappearing · ${disappearingTimer === 300 ? "5 min" : disappearingTimer === 3600 ? "1 h" : disappearingTimer === 86400 ? "24 h" : "7 d"}`
                  : "Disappearing messages"}
              </span>
            </button>
            <button
              onClick={() => { setMenuOpen(false); setReportOpen(true) }}
              className="w-full flex items-center gap-4 px-4 py-3.5 border-b border-white/6 text-left text-cream active:bg-white/[0.03]"
            >
              <Flag size={18} />
              <span className="font-semibold text-[14px]">Report</span>
            </button>

            <button onClick={() => setMenuOpen(false)} className="w-full h-11 mt-1 text-muted font-semibold text-[13.5px]">Cancel</button>
          </div>
        </div>
      )}

            {timerSheetOpen && (
        <div className="fixed inset-0 z-[200] flex items-end" onClick={() => setTimerSheetOpen(false)}>
          <div className="absolute inset-0 bg-black/60" />
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-[480px] mx-auto bg-[#0B0B14] rounded-t-[24px] border-t border-white/10 p-5 flex flex-col gap-2"
            style={{ paddingBottom: "max(20px, var(--safe-bottom, 8px))" }}
          >
            <div className="w-10 h-1 rounded-full bg-white/20 mx-auto mb-2" />
            <h3 className="text-cream font-extrabold text-[16px] mb-1">Disappearing messages</h3>
            <p className="text-muted text-[12.5px] leading-snug mb-3">
              New messages in this community chat will disappear after the chosen time.
            </p>
            {TIMER_OPTIONS.map((o) => {
              const active = (disappearingTimer || null) === (o.value || null)
              return (
                <button
                  key={String(o.value)}
                  onClick={async () => {
                    tap("light")
                    const savedBefore = disappearingTimer
                    setTimerSheetOpen(false)
                    try {
                      const response = await fetch(
                        `${API_BASE_URL}/api/communities/${encodeURIComponent(communityId)}/timer`,
                        {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ seconds: o.value }),
                        }
                      )
                      const body = await response.json()

                      if (!response.ok || body.success === false) {
                        throw new Error(body.error || "TIMER_SAVE_FAILED")
                      }

                      setDisappearingTimer(
                        body.data?.disappearing_timer_seconds ?? null
                      )
                    } catch (error) {
                      console.error("[timer-save] FAILED", {
                        error,
                        communityId,
                        value: o.value,
                      })
                      if (typeof setError === "function") {
                        setError("Timer save failed: " + error.message)
                      }
                      setDisappearingTimer(savedBefore)
                    }
                  }}
                  className="w-full flex items-center gap-4 px-4 py-3.5 border-b border-white/6 text-left active:bg-white/[0.03] last:border-b-0"
                >
                  <div className="flex-1 min-w-0">
                    <p className="text-cream text-[15px] font-medium">{o.label}</p>
                    {o.sub && <p className="text-muted text-[12px] mt-0.5">{o.sub}</p>}
                  </div>
                  {active && <span className="text-purple-400 text-[16px]">✓</span>}
                </button>
              )
            })}
          </div>
        </div>
      )}

<ReportModal
        open={reportOpen}
        onClose={() => setReportOpen(false)}
        target={communityId ? { id: communityId, name: communityName, isCommunity: true } : null}
      />

      {error && (
        <div className="text-danger text-[12.5px] bg-danger/10 border border-danger/30 rounded-xl px-3 py-2.5 mb-3">
          {error}
        </div>
      )}

      {pinnedMsg && !pinnedMsg.deleted_at && (
        <div className="mx-1 mb-2 rounded-2xl bg-purple-500/10 border border-purple-500/30 px-3 py-2 flex items-center gap-2.5">
          <Pin size={14} className="text-purple-300 shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-purple-300 text-[10.5px] font-black tracking-wider uppercase">Pinned</p>
            <p className="text-cream text-[13px] truncate">
              {pinnedMsg.media_url && !pinnedMsg.content
                ? "📎 Attachment"
                : (pinnedMsg.content || "").slice(0, 120)}
            </p>
          </div>
          <button
            onClick={() => togglePin(pinnedMsg)}
            className="shrink-0 text-muted text-[11.5px] font-semibold px-2 py-1"
            aria-label="Unpin"
          >
            Unpin
          </button>
        </div>
      )}

      {/* Messages */}
      <div
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-2 mb-3"
        style={{ maxHeight: '420px', minHeight: '260px' }}
      >
        {loading ? (
          <div className="grid place-items-center h-40 text-muted text-[13px]">
            Loading messages…
          </div>
        ) : visibleMessages.length === 0 ? (
          <div className="text-center py-12">
            <p className="text-cream font-semibold text-[14.5px] mb-1">No messages yet</p>
            <p className="text-muted text-[12.5px]">Say hello to the community.</p>
          </div>
        ) : (
          visibleMessages.map((m, i) => {
            const mine = m.sender_id === myId
            const p = profiles.get(m.sender_id)
            const photo = photos.get(m.sender_id)
            const name = p?.display_name || p?.username || 'Someone'
            const showDay = i === 0 || new Date(m.created_at).toDateString() !== new Date(messages[i-1].created_at).toDateString()
            return (
              <Fragment key={m.id}>
              {showDay && (
                <div className="flex justify-center py-3">
                  <span className="px-3 py-1 rounded-full bg-white/[0.05] border border-white/8 text-subtle text-[10.5px] font-bold tracking-wider uppercase">
                    {dayLabel(m.created_at)}
                  </span>
                </div>
              )}
              {i === firstUnreadIdx && (
                <div className="flex items-center gap-3 py-3 px-2">
                  <div className="flex-1 h-px bg-purple-500/30" />
                  <span className="text-purple-300 text-[10.5px] font-bold tracking-wider uppercase">New messages</span>
                  <div className="flex-1 h-px bg-purple-500/30" />
                </div>
              )}
              <div
                onTouchStart={(e) => onMsgPressStart(m, e)}
                onTouchEnd={() => onRowSwipeEnd(m)}
                onTouchMove={onRowTouchMove}
                onContextMenu={(e) => { e.preventDefault(); setActionsForMsg(m) }}
                onClick={() => onRowTap(m)}
                className={`flex ${mine ? 'justify-end' : 'justify-start'} gap-2 relative`}
                style={{
                  transform: swipeState.id === m.id ? `translateX(${swipeState.dx}px)` : undefined,
                  transition: swipeState.id === m.id ? "none" : "transform 180ms ease-out",
                }}
              >
                {swipeState.id === m.id && swipeState.dx > 10 && (
                  <div className="absolute left-1 top-1/2 -translate-y-1/2 pointer-events-none"
                       style={{ opacity: Math.min(1, swipeState.dx / 50) }}>
                    <div className="w-7 h-7 rounded-full grid place-items-center bg-purple-500/30 border border-purple-500/50">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#C084FC" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="9 17 4 12 9 7" />
                        <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
                      </svg>
                    </div>
                  </div>
                )}
                {!mine && (
                  <button
                    onClick={() => { tap('light'); nav('/profile/' + m.sender_id) }}
                    className="shrink-0"
                  >
                    <div className="w-7 h-7 rounded-full overflow-hidden bg-elevated border border-white/8">
                      {photo ? (
                        <img src={publicPhotoUrl(photo)} alt="" className="w-full h-full object-cover" />
                      ) : (
                        <div className="w-full h-full grid place-items-center text-[10px] font-black text-purple-400">
                          {name[0]}
                        </div>
                      )}
                    </div>
                  </button>
                )}

                <div className={`max-w-[78%] ${mine ? 'items-end' : 'items-start'} flex flex-col`}>
                  {!mine && (
                    <p className="text-[10.5px] text-subtle font-medium mb-0.5 px-1">
                      {name}
                    </p>
                  )}
                  {m.reply_to_id && (() => {
                    const parent = messages.find((x) => x.id === m.reply_to_id)
                    if (!parent) return null
                    const pName = parent.sender_id === myId ? "You" : (profiles.get(parent.sender_id)?.display_name || "Someone")
                    return (
                      <div className={`mb-1 px-3 py-1.5 rounded-xl text-[11.5px] border-l-2 ${mine ? "bg-purple-500/15 border-purple-300 text-purple-100" : "bg-white/5 border-white/30 text-muted"}`}>
                        <span className="font-bold block text-[10px] tracking-wide">{pName}</span>
                        <span className="truncate block">{parent.content || "📎 Attachment"}</span>
                      </div>
                    )
                  })()}

                  {heartBurstId === m.id && (
                    <div className="absolute inset-0 grid place-items-center pointer-events-none" style={{ zIndex: 20 }}>
                      <span className="text-[44px] leading-none animate-ping">❤️</span>
                    </div>
                  )}

                  {m.metadata?.poll && !m.deleted_at && (
                    <div className={`mb-1 ${mine ? 'flex justify-end' : 'flex justify-start'}`}>
                      <PollMessage
                        messageSource="community"
                        messageId={m.id}
                        poll={m.metadata.poll}
                        isMine={mine}
                      />
                    </div>
                  )}

                  <div
                    className={`px-3.5 py-2 text-[14px] leading-[1.4] break-words rounded-2xl ${
                      mine
                        ? 'bg-gradient-to-br from-purple-600 to-purple-500 text-white rounded-br-md shadow-[0_4px_14px_rgba(124,58,237,0.35)]'
                        : 'bg-elevated text-cream border border-white/8 rounded-bl-md'
                    }${
                      m.highlighted_until && new Date(m.highlighted_until) > new Date()
                        ? ' ring-2 ring-amber-400/70 shadow-[0_0_18px_rgba(245,158,11,0.5)]'
                        : ''
                    }`}
                  >
                    {m.view_once && m.media_url && !m.deleted_at ? (() => {
                      const viewed = Array.isArray(m.viewed_by) && m.viewed_by.includes(myId)
                      if (mine) return (
                        <div className="px-3 py-2 text-[13px] flex items-center gap-2 text-purple-200">
                          <span className="w-6 h-6 rounded-full grid place-items-center text-[11px] font-black border-2 border-purple-300">1</span>
                          <span>View once · {viewed ? "Opened" : "Sent"}</span>
                        </div>
                      )
                      if (viewed) return (
                        <div className="px-3 py-2 text-[13px] text-muted flex items-center gap-2">
                          <span className="w-6 h-6 rounded-full grid place-items-center text-[11px] font-black border-2 border-white/30">1</span>
                          <span>Opened</span>
                        </div>
                      )
                      return (
                        <button
                          onClick={() => { tap("light"); setViewOnceActive(m) }}
                          className="px-3 py-2 text-[13px] text-purple-100 flex items-center gap-2 active:opacity-80"
                        >
                          <span className="w-6 h-6 rounded-full grid place-items-center text-[11px] font-black border-2 border-purple-300">1</span>
                          <span>Tap to view · {m.media_type?.startsWith("audio/") ? "voice" : "photo"}</span>
                        </button>
                      )
                    })() : (
                    <>
                    {m.media_url && m.media_type && !m.media_type.startsWith("image/") && !m.media_type.startsWith("audio/") && !m.media_type.startsWith("video/") && (
                      <div className="max-w-[260px]"><DocBubble url={m.media_url} name={m.media_name} type={m.media_type} mine={mine} /></div>
                    )}
                    {m.media_url && m.media_type?.startsWith("image/") && (
                      <img
                        src={m.media_url}
                        alt=""
                        onClick={() => setLightboxUrl(m.media_url)}
                        className="block max-w-[220px] rounded-xl cursor-pointer active:opacity-90"
                        style={{ maxHeight: 260, objectFit: "cover" }}
                        loading="lazy"
                      />
                    )}
                    {m.media_url && m.media_type?.startsWith("audio/") && (
                      <AudioBubble src={m.media_url} mine={mine} />
                    )}
                    </>)}
                    {m.content && <Linkify text={m.content} mine={mine} />}
                  </div>
                  <div className="flex items-center gap-1 px-1 mt-0.5">
                    <p className="text-[10px] text-subtle">
                      {new Date(m.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                    </p>
                    {mine && !(m.highlighted_until && new Date(m.highlighted_until) > new Date()) && (
                      <button
                        onClick={() => highlightMessage(m.id)}
                        className="text-amber-400 hover:text-amber-300"
                        aria-label="Highlight message"
                        title="Highlight for 25 coins"
                      >
                        <Sparkles size={11} strokeWidth={2.3} />
                      </button>
                    )}
                    {m.highlighted_until && new Date(m.highlighted_until) > new Date() && (
                      <Sparkles size={11} strokeWidth={2.4} className="text-amber-400" />
                    )}
                  </div>

                  {(reactions[m.id] || []).length > 0 && (
                    <div className={`flex gap-0.5 mt-1 ${mine ? 'justify-end' : 'justify-start'} flex-wrap`}>
                      {Object.entries(
                        (reactions[m.id] || []).reduce((acc, r) => { acc[r.reaction] = (acc[r.reaction] || 0) + 1; return acc }, {})
                      ).map(([emoji, count]) => {
                        const myReact = (reactions[m.id] || []).find((r) => r.user_id === myId)
                        const mineReaction = myReact?.reaction === emoji
                        return (
                          <button
                            key={emoji}
                            onClick={() => toggleReaction(m.id, emoji)}
                            className={`text-[11px] px-1.5 py-0.5 rounded-full border ${mineReaction ? "bg-purple-500/20 border-purple-400/40" : "bg-white/[0.04] border-white/10"}`}
                          >
                            {emoji} {count > 1 ? count : ""}
                          </button>
                        )
                      })}
                    </div>
                  )}

                  {reactionPickerFor === m.id && (
                    <div className={`flex gap-1 mt-1 p-1.5 rounded-full bg-elevated border border-white/10 ${mine ? "justify-end ml-auto" : ""} w-fit`}>
                      {["❤️","😂","😍","👍","🔥","😮"].map((e) => (
                        <button
                          key={e}
                          onClick={() => toggleReaction(m.id, e)}
                          className="w-7 h-7 rounded-full grid place-items-center text-base hover:bg-white/10"
                        >
                          {e}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              </Fragment>
            )
          })
        )}
      </div>

      {attachment && (
        <div className="mx-1 mb-2 relative w-fit">
          <img src={attachmentPreview} alt="" className="rounded-xl max-h-32" />
          <button onClick={clearAttachment} className="absolute -top-2 -right-2 w-6 h-6 rounded-full bg-obsidian border border-white/20 grid place-items-center" aria-label="Remove">
            <X size={13} strokeWidth={2.6} className="text-cream" />
          </button>
        </div>
      )}

      {emojiOpen && (
        <EmojiPicker
          className="mx-1 mb-2"
          onPick={(e) => { setText((t) => (t + e).slice(0, 1000)); tap("light") }}
        />
      )}

      {replyingTo && (
        <div className="mx-1 mb-2 px-3 py-2 rounded-xl bg-elevated border border-purple-500/30 flex items-start gap-2">
          <div className="flex-1 min-w-0">
            <p className="text-purple-300 text-[10.5px] font-bold tracking-wide uppercase mb-0.5">
              Replying to {replyingTo.sender_id === myId ? "yourself" : (profiles.get(replyingTo.sender_id)?.display_name || "Someone")}
            </p>
            <p className="text-muted text-[12px] truncate">{replyingTo.content || "📎 Attachment"}</p>
          </div>
          <button onClick={() => setReplyingTo(null)} className="w-6 h-6 rounded-full grid place-items-center text-muted shrink-0" aria-label="Cancel">
            <X size={14} strokeWidth={2.4} />
          </button>
        </div>
      )}

      {actionsForMsg && (
        <MessageActionsSheet
          message={actionsForMsg}
          isMine={actionsForMsg.sender_id === myId}
          onClose={() => setActionsForMsg(null)}
          onReply={(m) => setReplyingTo(m)}
          onCopy={async () => { try { await navigator.clipboard.writeText(actionsForMsg.content || ""); setActionsForMsg(null) } catch {} }}
          onForward={(m) => { setActionsForMsg(null); setForwardingMsg(m) }}
          onDelete={deleteMessage}
          onReact={(emoji) => toggleReaction(actionsForMsg.id, emoji)}
          canUnsend={isWithinUnsendWindow(actionsForMsg.created_at)}
          isPinned={pinnedMsg?.id === actionsForMsg.id}
          onPin={togglePin}
        />
      )}

      {mentionResults.length > 0 && mentionQuery !== null && (
        <div className="shrink-0 mb-2 max-h-40 overflow-y-auto rounded-2xl bg-elevated border border-white/10 z-20">
          {mentionResults.map((u) => (
            <button
              key={u.id}
              onClick={() => {
                tap('light')
                setText((c) => c.replace(/@([a-z0-9_]{0,20})$/i, "@" + (u.username || "") + " "))
                setMentionResults([]); setMentionQuery(null)
              }}
              className="w-full flex items-center gap-3 px-3 py-2.5 text-left active:bg-white/[0.04] border-b border-white/6 last:border-b-0"
            >
              <span className="w-8 h-8 rounded-full bg-purple-600 grid place-items-center text-white font-black text-[11px] shrink-0">
                {(u.display_name || u.username || "?")[0].toUpperCase()}
              </span>
              <div className="flex-1 min-w-0">
                <p className="text-cream text-[13px] font-semibold truncate">{u.display_name || u.username}</p>
                {u.username && <p className="text-muted text-[11px] truncate">@{u.username}</p>}
              </div>
            </button>
          ))}
        </div>
      )}

      {/* Composer */}
      <div className="flex items-end gap-2 pt-2 border-t border-white/8">
        {!voice.recording && (
          <>
        <button
          onClick={() => setAttachMenuOpen(true)}
          className="w-10 h-10 rounded-full grid place-items-center text-muted shrink-0" aria-label="Attach"
        >
          <Paperclip size={19} strokeWidth={2.3} />
        </button>

        <button
          onClick={() => { tap("light"); setViewOnce((v) => !v) }}
          disabled={!attachment}
          className="w-10 h-10 rounded-full grid place-items-center shrink-0 disabled:opacity-40 relative"
          style={{ background: viewOnce ? "linear-gradient(135deg, #EC4899 0%, #A855F7 100%)" : "transparent" }}
          aria-label={viewOnce ? "Disable view once" : "Enable view once"}
        >
          <span className="font-black text-[12px]" style={{ color: viewOnce ? "#fff" : "#888" }}>1</span>
        </button>
        <button
          onClick={() => { setEmojiOpen((v) => !v); tap("light") }}
          className="w-10 h-10 rounded-full grid place-items-center text-muted shrink-0"  aria-label="Emoji"
        >
          <span className={`text-[18px] ${emojiOpen ? "opacity-100" : "opacity-70"}`}>😊</span>
        </button>
        <textarea 
          value={text}
          onChange={(e) => setText(e.target.value.slice(0, 2000))}
          placeholder="Message..."
          className="flex-1 bg-elevated border border-white/8 rounded-[22px] px-4 py-2.5 text-cream text-[14px] placeholder:text-subtle focus:outline-none focus:border-purple-500 resize-none max-h-28 min-w-0"
          style={{ minHeight: 44 }}
        />
          </>
        )}
        {voice.recording ? (
          <div className="flex-1 flex items-center gap-2 min-w-0 px-1">
      {/* Trash - Fixed Left */}
      <button onClick={() => cancelVoice} className="shrink-0 text-red-500 hover:text-red-400 p-2">
        <Trash2 size={22} strokeWidth={2.2} />
      </button>

      {/* Center Pill */}
      <div className="flex-1 min-w-0 flex items-center bg-[#1C1C1E] border border-white/10 rounded-full px-4 h-11">
        {/* Timer */}
        <span className="text-white text-[13px] font-mono font-semibold shrink-0 mr-3">
          {Math.floor((voice.seconds || 0) / 60)}:{(Math.floor((voice.seconds || 0) % 60)).toString().padStart(2, '0')}
        </span>

        {/* Waveform - Flexible but strictly clipped */}
        <div className="flex-1 min-w-0 h-6 flex items-center justify-center gap-[2px] overflow-hidden">
          {voice.waveform.slice(-30).map((level, i) => (
            <div key={i} className="w-[3px] bg-white/60 rounded-full transition-all duration-75" style={{ height: `${Math.max(10, level * 100)}%` }} />
          ))}
        </div>

        {/* ViewOnce "1" - Fixed Right Inside Pill */}
        <button onClick={() => { setViewOnce(v => !v); tap("light"); }} className="shrink-0 w-6 h-6 rounded-full grid place-items-center ml-3" style={{ background: viewOnce ? "linear-gradient(135deg, #EC4899 0%, #A855F7 100%)" : "transparent", border: viewOnce ? "none" : "1px solid #888" }}>
          <span className="font-black text-[10px]" style={{ color: viewOnce ? "#fff" : "#888" }}>1</span>
        </button>
      </div>

      {/* Send - Fixed Right */}
      <button onClick={() => sendVoice} className="shrink-0 text-purple-500 hover:text-purple-400 p-2">
        <Send size={22} strokeWidth={2.5} />
      </button>
    </div>
        ) : text.trim() || attachment ? (
          <button
            onClick={send}
            disabled={sending}
            className="w-11 h-11 rounded-full grid place-items-center bg-gradient-to-br from-purple-500 to-pink-500 text-white disabled:opacity-40 shrink-0"
            aria-label="Send"
          >
            <Send size={18} strokeWidth={2.4} />
          </button>
        ) : (
          <button
             onClick={startVoice}
            className="w-11 h-11 rounded-full grid place-items-center bg-gradient-to-br from-purple-500 to-pink-500 text-white shrink-0"
            aria-label="Record voice"
          >
            <Mic size={19} strokeWidth={2.4} />
          </button>
        )}
      </div>

      <input ref={docInputRef} type="file" accept="*/*" hidden onChange={pickDocument} />
      <input ref={fileInputRef} type="file" accept="image/*" hidden onChange={pickAttachment} />
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" hidden onChange={pickAttachment} />

      {attachMenuOpen && (
        <div className="fixed inset-0 z-[500] flex items-end" onClick={() => setAttachMenuOpen(false)}>
          <div className="absolute inset-0 bg-black/60" />
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-[480px] mx-auto bg-[#0B0B14] rounded-t-[24px] border-t border-white/10 p-5 flex flex-col gap-2"
            style={{ paddingBottom: "max(20px, var(--safe-bottom, 8px))" }}
          >
            <div className="w-10 h-1 rounded-full bg-white/20 mx-auto mb-2" />
            <button
              onClick={() => { setAttachMenuOpen(false); setTimeout(() => pickFromNativeCamera(), 100) }}
              className="w-full flex items-center gap-4 px-4 py-3.5 border-b border-white/6 text-left text-cream active:bg-white/[0.03]"
            >
              <Camera size={18} className="text-purple-300" />
              <span className="font-semibold text-[14px]">Take photo</span>
            </button>
            <button
              onClick={() => { setAttachMenuOpen(false); setTimeout(() => fileInputRef.current?.click(), 100) }}
              className="w-full flex items-center gap-4 px-4 py-3.5 border-b border-white/6 text-left text-cream active:bg-white/[0.03]"
            >
              <Paperclip size={18} className="text-purple-300" />
              <span className="font-semibold text-[14px]">Choose from gallery</span>
            </button>
            <button onClick={() => { setAttachMenuOpen(false); setTimeout(() => setPollComposerOpen(true), 120) }}
              className="w-full flex items-center gap-4 px-4 py-3.5 border-b border-white/6 text-left text-cream active:bg-white/[0.03]">
              <span className="text-purple-300 text-[18px]">📊</span>
              <span className="font-semibold text-[14px]">Create a poll</span>
            </button>
            <button onClick={() => setAttachMenuOpen(false)} className="w-full h-11 mt-1 text-muted font-semibold text-[13.5px]">Cancel</button>
          </div>
        </div>
      )}

      {pollComposerOpen && (
        <PollComposer
          onClose={() => setPollComposerOpen(false)}
          onSend={sendPoll}
        />
      )}

      <ImageLightbox url={lightboxUrl} onClose={() => setLightboxUrl(null)} />

      {forwardingMsg && (
        <ForwardPicker
          message={forwardingMsg}
          onClose={() => setForwardingMsg(null)}
          onForwarded={() => {}}
        />
      )}
    </div>
  )
}

function dayLabel(iso) {
  const d = new Date(iso)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return "Today"
  const yest = new Date(now); yest.setDate(now.getDate() - 1)
  if (d.toDateString() === yest.toDateString()) return "Yesterday"
  const days = (now - d) / (1000 * 60 * 60 * 24)
  if (days < 7) return d.toLocaleDateString([], { weekday: "long" })
  return d.toLocaleDateString([], { month: "long", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined })
}
