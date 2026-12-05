const fs = require("fs");
const dry = process.argv.includes("--dry-run");
const stop = (m) => { console.error("STOP: " + m + "; no changes made"); process.exit(1); };
const count = (s, sub) => s.split(sub).length - 1;
const out = {};

// ---------- 1. src/lib/drafts.js ----------
{
  const F = "src/lib/drafts.js";
  const s = fs.readFileSync(F, "utf8");
  if (s.includes("/api/drafts")) stop("drafts.js already migrated");
  const sigs = [
    "export function autosaveDraft(userId, kind, payload, previewUrl)",
    "export async function deleteDraft(id)",
    "export async function deleteDraftsByKind(userId, kind)",
    "export async function listDrafts(userId)"
  ];
  for (const g of sigs) if (count(s, g) !== 1) stop("drafts.js signature missing: " + g);
  if (count(s, "export ") !== 4) stop("drafts.js has unexpected extra exports");
  out[F] = fs.readFileSync("scripts/patches/drafts-lib.txt", "utf8");
}

// ---------- 2. ReelDecorate.jsx ----------
{
  const F = "src/components/ReelDecorate.jsx";
  let s = fs.readFileSync(F, "utf8");
  const imp = 'import { supabase } from "../lib/supabase"';
  if (count(s, imp) !== 1) stop("ReelDecorate supabase import count " + count(s, imp));
  s = s.replace(imp, 'import { saveDraftNow } from "../lib/drafts"');

  const startMark = "// Mirror into universal drafts table";
  const endMark = 'console.warn("draft mirror failed", e) }';
  if (count(s, startMark) !== 1 || count(s, endMark) !== 1) stop("ReelDecorate mirror block markers not unique");
  const a = s.lastIndexOf("\n", s.indexOf(startMark)) + 1;
  const e = s.indexOf(endMark) + endMark.length;
  const old = s.slice(a, e);
  if (count(old, 'from("drafts")') !== 3) stop("ReelDecorate mirror block shape unexpected");
  const ind = s.slice(a).match(/^[ \t]*/)[0];
  const neu = [
    "// Mirror into universal drafts table (for Drafts screen)",
    "try {",
    "  if (user?.id) {",
    "    const firstUrl = serializableClips[0]?.url || null",
    "    await saveDraftNow(user.id, \"reel\", {",
    "      local_id: \"current\",",
    "      clip_count: serializableClips.length,",
    "      filter_id: filterId,",
    "      caption: \"\",",
    "    }, firstUrl && !firstUrl.startsWith(\"blob:\") ? firstUrl : null)",
    "  }",
    "} catch (e) { console.warn(\"draft mirror failed\", e) }"
  ].map(l => ind + l).join("\n");
  s = s.slice(0, a) + neu + s.slice(e);
  if (s.includes("supabase")) stop("ReelDecorate still references supabase");
  out[F] = s;
}

// ---------- 3. ReelComposer.jsx ----------
{
  const F = "src/components/ReelComposer.jsx";
  let s = fs.readFileSync(F, "utf8");
  const old = 'try { await supabase.from("drafts").delete().eq("user_id", myId).eq("kind", "reel") } catch {}';
  if (count(s, old) !== 1) stop("ReelComposer delete line count " + count(s, old));
  s = s.replace(old, 'try { await deleteDraftsByKind(myId, "reel") } catch {}');
  const impAnchor = 'import { getReelDraft, clearReelDraft } from "../lib/draftStore"';
  if (count(s, impAnchor) !== 1) stop("ReelComposer draftStore import not unique");
  if (s.includes('from "../lib/drafts"')) stop("ReelComposer already imports lib/drafts");
  s = s.replace(impAnchor, impAnchor + '\nimport { deleteDraftsByKind } from "../lib/drafts"');
  if (s.includes('from("drafts")')) stop("ReelComposer still has drafts call");
  out[F] = s;
}

// ---------- 4. PostComposer.jsx ----------
{
  const F = "src/components/PostComposer.jsx";
  let s = fs.readFileSync(F, "utf8");
  const imp = 'import { autosaveDraft, deleteDraftsByKind } from "../lib/drafts"';
  if (count(s, imp) !== 1) stop("PostComposer drafts import count " + count(s, imp));
  s = s.replace(imp, 'import { autosaveDraft, deleteDraftsByKind, getDraft } from "../lib/drafts"');
  const old = 'const { data } = await supabase.from("drafts").select("payload").eq("id", resumeDraftId).maybeSingle()';
  if (count(s, old) !== 1) stop("PostComposer resume select count " + count(s, old));
  s = s.replace(old, "const data = await getDraft(resumeDraftId).catch(() => null)");
  if (s.includes('from("drafts")')) stop("PostComposer still has drafts call");
  out[F] = s;
}

if (dry) {
  console.log("DRY RUN OK: would update " + Object.keys(out).join(", ") + ". No files written.");
} else {
  for (const [f, c] of Object.entries(out)) fs.writeFileSync(f, c);
  console.log("Updated " + Object.keys(out).length + " files");
}
