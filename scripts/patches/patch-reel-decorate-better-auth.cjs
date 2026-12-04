const fs = require("fs");
const FILE = "src/components/ReelDecorate.jsx";
const dry = process.argv.includes("--dry-run");
let s = fs.readFileSync(FILE, "utf8");

// 1. Add useAuth import next to supabase
{
  const anchor = 'import { supabase } from "../lib/supabase"';
  const n = s.split(anchor).length - 1;
  if (n !== 1) { console.error("STOP: supabase import not unique (" + n + ")"); process.exit(1); }
  if (s.includes('from "../lib/auth"')) { console.error("STOP: useAuth already imported"); process.exit(1); }
  s = s.replace(anchor, anchor + '\nimport { useAuth } from "../lib/auth"');
}

// 2. Insert hook as first line inside the component
{
  const decl = "export default function ReelDecorate({ clips, onBack, onNext, initialOverlays }) {";
  const n = s.split(decl).length - 1;
  if (n !== 1) { console.error("STOP: ReelDecorate declaration not unique (" + n + ")"); process.exit(1); }
  s = s.replace(decl, decl + "\n  const { user } = useAuth()");
}

// 3. Replace getUser() block
{
  const oldBlock = `        const { data: authData } = await supabase.auth.getUser()
        const uid = authData?.user?.id`;
  const n = s.split(oldBlock).length - 1;
  if (n !== 1) { console.error("STOP: getUser block not unique (" + n + ")"); process.exit(1); }
  s = s.replace(oldBlock, "        const uid = user?.id");
}

// 4. Safety
if (s.includes("supabase.auth")) { console.error("STOP: leftover supabase.auth"); process.exit(1); }
const draftsCount = (s.match(/supabase\.from\("drafts"\)/g) || []).length;
if (draftsCount !== 2) {
  console.error("STOP: expected 2 remaining drafts calls, found " + draftsCount);
  process.exit(1);
}

if (dry) {
  console.log("DRY RUN OK: ReelDecorate.jsx can be patched.");
  console.log("Would add useAuth import, add const { user } = useAuth(), replace getUser block with user?.id.");
} else {
  fs.writeFileSync(FILE, s);
  console.log("Updated " + FILE);
}
