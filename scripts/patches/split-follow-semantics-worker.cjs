"use strict";
const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const W = path.resolve(__dirname, "../../backend/_worker.js");

function stop(m) { console.error("STOP: " + m); process.exit(1); }
function count(s, n) { return s.split(n).length - 1; }
function lineNo(s, i) { return s.slice(0, i).split("\n").length; }

const TOKENS = [
  { t: "us.who_can_see_reels IN ('following', 'followers')",  col: "us.who_can_see_reels" },
  { t: "us.who_can_see_online IN ('following', 'followers')", col: "us.who_can_see_online" },
];

// Walk back to the enclosing "OR (" and forward to its matching ")" by paren balance.
function clauseAround(src, tokenIdx) {
  const orIdx = src.lastIndexOf("OR (", tokenIdx);
  if (orIdx === -1) return null;
  const openIdx = src.indexOf("(", orIdx);
  if (openIdx === -1 || openIdx > tokenIdx) return null;
  let depth = 0, inStr = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (inStr) { if (ch === "'") inStr = false; continue; }
    if (ch === "'") { inStr = true; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") { depth--; if (depth === 0) return { start: orIdx, end: i + 1 }; }
  }
  return null;
}

const SWAP = /(f\.follower_id\s*=\s*)([^\s)]+)([\s\S]*?)(f\.following_id\s*=\s*)([^\s)]+)/;

const orig = fs.readFileSync(W, "utf8");
let out = orig;

const total = TOKENS.reduce((n, x) => n + count(out, x.t), 0);
if (total !== 8) stop("expected 8 combined-token occurrences, found " + total + ". Nothing written.");

let done = 0;
for (let guard = 0; guard < 20; guard++) {
  let hit = null;
  for (const x of TOKENS) {
    const i = out.indexOf(x.t);
    if (i !== -1 && (!hit || i < hit.idx)) hit = { idx: i, ...x };
  }
  if (!hit) break;

  const c = clauseAround(out, hit.idx);
  if (!c) stop("could not locate enclosing OR(...) clause at line " + lineNo(out, hit.idx));

  const clause = out.slice(c.start, c.end);
  if (count(clause, hit.t) !== 1) stop("clause at line " + lineNo(out, hit.idx) + " contains " + count(clause, hit.t) + " tokens.");
  if (count(clause, "EXISTS") !== 1) stop("clause at line " + lineNo(out, hit.idx) + " has " + count(clause, "EXISTS") + " EXISTS; expected 1.");
  if (clause.length > 600) stop("clause at line " + lineNo(out, hit.idx) + " is " + clause.length + " chars; too large.");

  // "People I follow": keep direction exactly as written (owner -> viewer)
  const followingClause = clause.replace(hit.t, hit.col + " = 'following'");

  // "My followers": same clause with the two follow operands swapped
  const m = SWAP.exec(followingClause);
  if (!m) stop("no f.follower_id/f.following_id pair in clause at line " + lineNo(out, hit.idx));
  const A = m[2], B = m[5];
  if (A === B) stop("identical follow operands at line " + lineNo(out, hit.idx));
  const followersClause = followingClause
    .replace(hit.col + " = 'following'", hit.col + " = 'followers'")
    .replace(SWAP, (_s, p1, _a, p3, p4) => p1 + B + p3 + p4 + A);

  if (followersClause === followingClause) stop("swap produced no change at line " + lineNo(out, hit.idx));

  // Reuse the file's own indentation
  const ls = out.lastIndexOf("\n", c.start) + 1;
  const pre = out.slice(ls, c.start);
  const sep = clause.includes("\n") && /^[ \t]*$/.test(pre) ? "\n" + pre : " ";

  console.log("  + line " + lineNo(out, hit.idx) + ": " + hit.col + "  following(" + A + "->" + B + ")  followers(" + B + "->" + A + ")");
  out = out.slice(0, c.start) + followingClause + sep + followersClause + out.slice(c.end);
  done++;
}

if (done !== 8) stop("processed " + done + " clauses; expected 8.");

for (const x of TOKENS) if (out.includes(x.t)) stop("combined token remains: " + x.t);
const fg = count(out, "us.who_can_see_reels = 'following'") + count(out, "us.who_can_see_online = 'following'");
const fr = count(out, "us.who_can_see_reels = 'followers'") + count(out, "us.who_can_see_online = 'followers'");
if (fg !== 8) stop("expected 8 'following' branches, found " + fg + ".");
if (fr !== 8) stop("expected 8 'followers' branches, found " + fr + ".");

console.log("Delta: " + (out.length - orig.length) + " chars");
console.log("  following = owner follows viewer");
console.log("  followers = viewer follows owner");
if (DRY) { console.log("DRY RUN: nothing written."); process.exit(0); }
fs.writeFileSync(W, out, "utf8");
console.log("Written: " + W);
