"use strict";

const fs = require("fs");
const path = require("path");

const DRY = process.argv.includes("--dry-run");
const ROOT = path.resolve(__dirname, "../..");
const FILES = [
  path.join(ROOT, "src/lib/settings.jsx"),
  path.join(__dirname, "settings-provider-replacement.txt"),
];

function stop(message) {
  console.error("STOP: " + message);
  process.exit(1);
}

function count(source, needle) {
  return source.split(needle).length - 1;
}

const OLD = '{ id: "followers", label: "People I follow" }';
const NEW = '{ id: "following", label: "People I follow" }';

const prepared = [];

for (const file of FILES) {
  const original = fs.readFileSync(file, "utf8");
  const found = count(original, OLD);

  if (found !== 4) {
    stop(
      path.relative(ROOT, file) +
      ": expected 4 mislabeled followers options, found " + found +
      ". Nothing written."
    );
  }

  const output = original.split(OLD).join(NEW);

  if (count(output, OLD) !== 0) {
    stop(path.relative(ROOT, file) + ": old token remains.");
  }

  if (count(output, NEW) !== 4) {
    stop(path.relative(ROOT, file) + ": expected 4 corrected following options.");
  }

  prepared.push({ file, original, output });

  console.log(
    path.relative(ROOT, file) +
    ": corrected " + found + " option(s)"
  );
}

console.log("Semantics:");
console.log("  following = People I follow (owner follows viewer)");
console.log("  followers = My followers (viewer follows owner)");
console.log("  My followers is not exposed until worker rules are split");

if (DRY) {
  console.log("DRY RUN: nothing written.");
  process.exit(0);
}

for (const item of prepared) {
  fs.writeFileSync(item.file, item.output, "utf8");
  console.log("Written: " + item.file);
}
