#!/bin/sh
cd "$(git rev-parse --show-toplevel)"
{
echo "# STATUS SNAPSHOT $(date -u '+%Y-%m-%d %H:%M') UTC (generated read-only, may be stale)"
echo; echo "## git status"; git status -sb | head -40
echo; echo "## last 25 commits"; git log --oneline -25
echo; echo "## tags"; git tag | tail -20 | tr '\n' ' '
echo; echo; echo "## uncommitted changes summary"; git diff --stat | tail -15
echo; echo "## undefined-identifier guard"; node scripts/check-undef.cjs 2>&1 | tail -8
echo; echo "## supabase references left in src"; grep -ro "supabase\." src | wc -l
echo; echo "## enforcement flags: Cloudflare secrets, ask the owner for current state"
} > docs/STATUS-SNAPSHOT.md
