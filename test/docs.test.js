"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { VERSION } = require("../src/plugin");
const root = path.join(__dirname, "..");
const files = ["README.md", "RELEASE_NOTES.md", ...fs.readdirSync(path.join(root, "docs")).filter(f => f.endsWith(".md")).map(f => "docs/" + f)];
const read = file => fs.readFileSync(path.join(root, file), "utf8");
// GitHub's heading anchors: lower case, punctuation removed, spaces to hyphens.
const anchors = file => [...read(file).matchAll(/^#+ (.+)$/gm)].map(m => m[1].toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-"));

test("release notes describe the packaged version", () => {
  assert.match(read("RELEASE_NOTES.md").split("\n")[0], new RegExp(`v${VERSION.replaceAll(".", "\\.")}$`));
});
test("documentation links, anchors and images exist, and no image is unused", () => {
  const used = new Set();
  for (const file of files) for (const [, link, image] of read(file).matchAll(/\]\(([^)\s]+)\)|<img src="([^"]+)"/g)) {
    const target = link ?? image;
    if (/^https?:/.test(target)) continue;
    const [name, anchor] = target.split("#");
    const linked = name ? path.join(path.dirname(file), name) : file;
    assert.ok(fs.existsSync(path.join(root, linked)), `${file}: ${target}`);
    used.add(path.normalize(linked));
    if (anchor) assert.ok(anchors(linked).includes(anchor), `${file}: missing heading ${target}`);
  }
  for (const image of fs.readdirSync(path.join(root, "docs/images"))) assert.ok(used.has(`docs/images/${image}`), `unused image ${image}`);
});
