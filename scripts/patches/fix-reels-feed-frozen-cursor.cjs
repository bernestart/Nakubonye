"use strict";

const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const ROOT = path.resolve(__dirname, "../..");
const FILES = [
  path.join(ROOT, "backend/_worker.js"),
  path.join(__dirname, "reels-feed-route.txt"),
];

function stop(message) {
  console.error("STOP: " + message);
  process.exit(1);
}

function count(source, needle) {
  return source.split(needle).length - 1;
}

const OLD_AS_OF =
  'const asOf = url.searchParams.get("as_of") || new Date().toISOString();';

const NEW_AS_OF =
  'let asOf = url.searchParams.get("as_of") || new Date().toISOString();';

const OLD_PARSE = `            if (cursor) {
              const parts = cursor.split("|");
              if (parts.length === 2 && /^-?\\d+(\\.\\d+)?$/.test(parts[0]) && BIGINT_RE.test(parts[1])) {
                cursorScore = parts[0];
                cursorId = parts[1];
              }
            }`;

const NEW_PARSE = `            if (cursor) {
              const parts = cursor.split("|");

              // Current cursor: as_of|score|id.
              // Freezing as_of keeps ranking stable across every page.
              if (
                parts.length === 3
                && isIsoLike(parts[0])
                && /^-?\\d+(\\.\\d+)?$/.test(parts[1])
                && BIGINT_RE.test(parts[2])
              ) {
                asOf = parts[0];
                cursorScore = parts[1];
                cursorId = parts[2];
              } else if (
                // Temporary compatibility with cursors issued before this fix.
                parts.length === 2
                && /^-?\\d+(\\.\\d+)?$/.test(parts[0])
                && BIGINT_RE.test(parts[1])
              ) {
                cursorScore = parts[0];
                cursorId = parts[1];
              }
            }`;

const OLD_CURSOR =
  '? String(last.feed_score) + "|" + String(last.id)';

const NEW_CURSOR =
  '? String(asOf) + "|" + String(last.feed_score) + "|" + String(last.id)';

const prepared = [];

for (const file of FILES) {
  const original = fs.readFileSync(file, "utf8");
  let output = original;

  for (const [label, oldText] of [
    ["asOf declaration", OLD_AS_OF],
    ["For You cursor parser", OLD_PARSE],
    ["For You next cursor", OLD_CURSOR],
  ]) {
    const found = count(output, oldText);
    if (found !== 1) {
      stop(
        path.relative(ROOT, file) + ": " + label +
        " found " + found + " times; expected exactly 1. Nothing written."
      );
    }
  }

  output = output.replace(OLD_AS_OF, NEW_AS_OF);
  output = output.replace(OLD_PARSE, NEW_PARSE);
  output = output.replace(OLD_CURSOR, NEW_CURSOR);

  if (!output.includes('String(asOf) + "|" + String(last.feed_score)')) {
    stop(path.relative(ROOT, file) + ": frozen cursor was not installed.");
  }

  if (!output.includes("parts.length === 3")) {
    stop(path.relative(ROOT, file) + ": three-part cursor parser is missing.");
  }

  prepared.push({ file, original, output });

  console.log(
    path.relative(ROOT, file) +
    ": delta " + (output.length - original.length) + " chars"
  );
}

console.log("Changes prepared:");
console.log("  - For You cursor becomes as_of|score|id");
console.log("  - later pages restore the original frozen as_of");
console.log("  - old score|id cursors remain temporarily accepted");

if (DRY) {
  console.log("DRY RUN: nothing written.");
  process.exit(0);
}

for (const item of prepared) {
  fs.writeFileSync(item.file, item.output, "utf8");
  console.log("Written: " + item.file);
}
