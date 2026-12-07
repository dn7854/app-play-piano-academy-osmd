/**
 * One-time patch of the app's own score page (assets/academy-embed/index.html)
 * with the three OSMD fixes made on the website:
 *   1. a truncated <movement-title> (e.g. "Exercise X" for "Exercise XXXI") is
 *      completed from the engraved page-1 credit title before OSMD loads it;
 *   2. measure numbers in the first two measures of the first system are hidden
 *      when the score opens with a pickup measure;
 *   3. the header is built from the page-1 credits: large centered credit =
 *      title, series line = lyricist slot (left), right-side credit = composer
 *      (drawSubtitle false, drawLyricist true).
 * The helpers are src/score/osmd/*.ts, compiled and inlined as d8rOsmdTitle and
 * d8rOsmdPickup. The snapshot is minified, so the hook points are exact strings;
 * every one must match exactly once or nothing is written.
 *
 * Usage: node scripts/patch-academy-osmd-header.mjs
 * Refuses to run twice (looks for the start marker). To redo it, restore the
 * snapshot first.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const root = process.cwd();
const htmlFile = path.join(root, "assets", "academy-embed", "index.html");
const START = "/*d8r-osmd-header:start*/";
const END = "/*d8r-osmd-header:end*/";

if (!fs.existsSync(htmlFile)) {
  console.error("assets/academy-embed/index.html is missing.");
  process.exit(1);
}
const before = fs.statSync(htmlFile);
let html = fs.readFileSync(htmlFile, "utf8");
if (html.includes(START)) {
  console.log("Already patched. Nothing to do.");
  process.exit(0);
}

function compile(name) {
  const source = fs.readFileSync(path.join(root, "src", "score", "osmd", name), "utf8");
  const out = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019, removeComments: true },
  }).outputText;
  if (/<\/script|<!--/i.test(out)) throw new Error(`${name}: output would break the inline <script>`);
  return `(function(exports){${out}\nreturn exports;})({})`;
}

function replaceOnce(text, from, to) {
  const first = text.indexOf(from);
  if (first < 0) throw new Error(`Hook not found: ${from.slice(0, 80)}`);
  if (text.indexOf(from, first + from.length) >= 0) throw new Error(`Hook is not unique: ${from.slice(0, 80)}`);
  return text.slice(0, first) + to + text.slice(first + from.length);
}

const helpers =
  `${START}var d8rOsmdTitle=${compile("osmd-title.ts")};` +
  `var d8rOsmdPickup=${compile("osmd-pickup-measure-numbers.ts")};${END}`;

// loadScore (G1): complete a truncated title, and return the engraved header.
html = replaceOnce(html, "async function G1(e){", `${helpers}async function G1(e){`);
html = replaceOnce(
  html,
  "let o=r.replace(/<direction\\b[\\s\\S]*?<\\/direction>/g,c=>c.replace(k1,\"\")).replace(/<dynamics\\b[^>]*>/g,c=>c.replace(k1,\"\")),{scale:m,heterogeneous:h}=B1(r);",
  "let d8rT=d8rOsmdTitle.readMusicXmlTitleFields(d),o=d8rOsmdTitle.patchTruncatedMusicXmlTitle(r.replace(/<direction\\b[\\s\\S]*?<\\/direction>/g,c=>c.replace(k1,\"\")).replace(/<dynamics\\b[^>]*>/g,c=>c.replace(k1,\"\")),d8rT.workTitle,d8rT.movementTitle,d8rT.creditTitle),{scale:m,heterogeneous:h}=B1(r);",
);
html = replaceOnce(
  html,
  "{xml:o,copyright:i,staffScale:m}}catch{",
  "{xml:o,copyright:i,staffScale:m,header:d8rOsmdTitle.readEngravedScoreHeaderFromDoc(d)}}catch{",
);

// OSMD options: the series line is drawn through the lyricist slot.
html = replaceOnce(html, "drawSubtitle:!1,drawComposer:!0,drawLyricist:!1,", "drawSubtitle:!1,drawComposer:!0,drawLyricist:!0,");

// After load: apply the engraved header (title, composer, series line).
html = replaceOnce(html, "let{xml:et,copyright:ut,staffScale:$e}=await G1(e);", "let{xml:et,copyright:ut,staffScale:$e,header:d8rHeader}=await G1(e);");
html = replaceOnce(
  html,
  "ut&&(We.Sheet.CopyrightString=ut),G.current=xh($e),",
  "ut&&(We.Sheet.CopyrightString=ut),d8rOsmdTitle.applyEngravedHeaderToOsmd(We.Sheet,d8rHeader),G.current=xh($e),",
);

// After every render: hide the opening pickup measure numbers (before the slur lift Y1).
html = replaceOnce(html, "Ce.render(),U1(Ce),Y1(Ce),", "Ce.render(),U1(Ce),d8rOsmdPickup.hideOpeningPickupMeasureNumbers(Ce),Y1(Ce),");

// Syntax check every inline script before writing.
for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);

const now = fs.statSync(htmlFile);
if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) {
  console.error("index.html changed while patching. Nothing written; run again.");
  process.exit(1);
}
fs.writeFileSync(htmlFile, html);
console.log(`Patched ${path.relative(root, htmlFile)} (+${html.length - before.size} bytes).`);