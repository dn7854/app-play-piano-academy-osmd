// src/score/osmd/osmd-title.ts
//
// OSMD sets Sheet.Title from <work-title>, or from <movement-title> when
// work-title is missing. It only falls back to page-1 <credit type="title">
// when that Title is still empty. Finale/Dolet often writes a truncated
// movement-title for roman-numeral names (e.g. "Exercise X" for
// "Exercise XXXI"), so the engraved credit is ignored and the score shows
// the stump. Prefer the credit title when it is a longer completion of the
// metadata title. Do not invent titles, and do not replace a metadata title
// that is not a prefix of the credit (they can be intentionally different).
//
// Grade II collection scores put the series name in movement-title and in a
// small left credit-type=title, and the piece name in a large centered
// untyped credit. OSMD then uses the series as Title and stuffs the piece
// name (plus copyright) into Subtitle, which we do not draw. Composer is
// only picked up when the credit is type=composer or justify=right; many
// Finale exports (including most pickup pieces) omit justify. After load we
// apply resolveEngravedScoreHeader: large centered credit as the title,
// series line in the left (lyricist) slot, right-side name as composer.

export function preferEngravedCreditTitle(
  metadataTitle: string | null | undefined,
  creditTitle: string | null | undefined,
): string | null {
  const meta = metadataTitle?.trim() ?? "";
  const credit = creditTitle?.trim() ?? "";
  if (!credit) return null;
  // OSMD already uses the credit when Title is empty; no XML patch needed.
  if (!meta) return null;
  if (credit === meta) return null;
  if (credit.startsWith(meta) && credit.length > meta.length) return credit;
  return null;
}

export function musicXmlMetadataTitle(
  workTitle: string | null | undefined,
  movementTitle: string | null | undefined,
): { field: "work-title" | "movement-title"; text: string } | null {
  const work = workTitle?.trim() ?? "";
  if (work) return { field: "work-title", text: work };
  const movement = movementTitle?.trim() ?? "";
  if (movement) return { field: "movement-title", text: movement };
  return null;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * If the engraved credit title completes a truncated work/movement title,
 * patch that tag in the MusicXML string. Leaves the XML unchanged otherwise.
 */
export function patchTruncatedMusicXmlTitle(
  xml: string,
  workTitle: string | null | undefined,
  movementTitle: string | null | undefined,
  creditTitle: string | null | undefined,
): string {
  const meta = musicXmlMetadataTitle(workTitle, movementTitle);
  if (!meta) return xml;
  const next = preferEngravedCreditTitle(meta.text, creditTitle);
  if (!next) return xml;
  const re = new RegExp(`(<${meta.field}\\b[^>]*>)[\\s\\S]*?(</${meta.field}>)`, "i");
  if (!re.test(xml)) return xml;
  return xml.replace(re, `$1${escapeXml(next)}$2`);
}

export function readMusicXmlTitleFields(doc: Document): {
  workTitle: string | null;
  movementTitle: string | null;
  creditTitle: string | null;
} {
  const textOf = (el: Element | null | undefined): string | null => {
    const t = el?.textContent?.trim() ?? "";
    return t || null;
  };
  const workTitle = textOf(doc.getElementsByTagName("work-title")[0]);
  const movementTitle = textOf(doc.getElementsByTagName("movement-title")[0]);
  let creditTitle: string | null = null;
  const credits = Array.from(doc.getElementsByTagName("credit"));
  for (const credit of credits) {
    const page = credit.getAttribute("page");
    if (page && page !== "1") continue;
    const type =
      credit.getElementsByTagName("credit-type")[0]?.textContent?.trim().toLowerCase() ?? "";
    if (type !== "title") continue;
    const joined = Array.from(credit.getElementsByTagName("credit-words"))
      .map((w) => w.textContent?.trim() || "")
      .filter(Boolean)
      .join(" ")
      .trim();
    if (joined) {
      creditTitle = joined;
      break;
    }
  }
  return { workTitle, movementTitle, creditTitle };
}

export interface EngravedCreditWords {
  type: string;
  text: string;
  x: number | null;
  y: number | null;
  justify: string;
  valign: string;
  fontSize: number | null;
}

export interface EngravedScoreHeader {
  title: string | null;
  subtitle: string | null;
  composer: string | null;
}

export const EMPTY_ENGRAVED_HEADER: EngravedScoreHeader = {
  title: null,
  subtitle: null,
  composer: null,
};

const GENERIC_SCORE_LABEL =
  /^(score|piano score|piano solo|piano|sheet|sheet music|music)$/i;
const COPYRIGHT_TEXT = /copyright|©|all rights reserved|danijelbreceljeditions/i;
const FILENAME_TEXT = /\.(musx|musicxml|mxl|xml|mid|midi|pdf)$/i;
const TEMPO_ONLY = /^\d+\s*b\.?p\.?m\.?$/i;
const PAGE_NUMBER_ONLY = /^\d+$/;
const SKIP_CREDIT_TYPES = new Set([
  "composer",
  "arranger",
  "rights",
  "copyright",
  "page",
  "page number",
  "title",
]);

const LARGE_TITLE_FONT = 18;
const RIGHT_SIDE_X = 800;

function parseNum(value: string | null): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeTitle(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function cleanText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

export function isJunkSubtitle(
  text: string,
  knownTitles: Array<string | null | undefined> = [],
): boolean {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return true;
  const normalized = normalizeTitle(trimmed);
  if (knownTitles.some((title) => normalizeTitle(title) === normalized)) return true;
  if (GENERIC_SCORE_LABEL.test(trimmed)) return true;
  if (COPYRIGHT_TEXT.test(trimmed)) return true;
  if (FILENAME_TEXT.test(trimmed)) return true;
  if (TEMPO_ONLY.test(trimmed)) return true;
  if (PAGE_NUMBER_ONLY.test(trimmed)) return true;
  return false;
}

/** Page-1 left header credit, not a large centered title or a mid-page label. */
export function isLeftHeaderCredit(
  credit: EngravedCreditWords,
  options: { allowTitleType?: boolean } = {},
): boolean {
  if (credit.type === "subtitle") return false;
  if (SKIP_CREDIT_TYPES.has(credit.type) && !(options.allowTitleType && credit.type === "title")) {
    return false;
  }
  if (credit.valign === "bottom") return false;
  if (credit.justify === "right" || credit.justify === "center") return false;
  if (credit.fontSize != null && credit.fontSize >= LARGE_TITLE_FONT) return false;
  if (credit.justify === "left") return credit.x == null || credit.x < 400;
  if (credit.x == null) return false;
  // True left margin (Finale series names sit around x=70–140; mid-page
  // labels like "THEMA" are further in).
  return credit.x < 200;
}

/**
 * Prefer credit-type=subtitle, otherwise the topmost left-side header credit.
 * Skips copyright, generic "Score" labels, filenames, tempo, page numbers,
 * and text that duplicates the work/movement/credit title.
 */
export function extractEngravedSubtitle(
  credits: EngravedCreditWords[],
  titles: {
    workTitle?: string | null;
    movementTitle?: string | null;
    creditTitle?: string | null;
  },
  options: { allowTitleType?: boolean } = {},
): string | null {
  const knownTitles = [titles.workTitle, titles.movementTitle, titles.creditTitle];

  const typed = credits
    .filter((c) => c.type === "subtitle")
    .map((c) => c.text.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  for (const text of typed) {
    if (!isJunkSubtitle(text, knownTitles)) return text;
  }

  const left = credits
    .filter((c) => isLeftHeaderCredit(c, options))
    .slice()
    .sort((a, b) => (b.y ?? 0) - (a.y ?? 0));
  for (const credit of left) {
    const text = credit.text.replace(/\s+/g, " ").trim();
    if (!isJunkSubtitle(text, knownTitles)) return text;
  }
  return null;
}

export function readPageOneCreditWords(doc: Document): EngravedCreditWords[] {
  const out: EngravedCreditWords[] = [];
  for (const credit of Array.from(doc.getElementsByTagName("credit"))) {
    const page = credit.getAttribute("page");
    if (page && page !== "1") continue;
    const type =
      credit.getElementsByTagName("credit-type")[0]?.textContent?.trim().toLowerCase() ?? "";
    for (const words of Array.from(credit.getElementsByTagName("credit-words"))) {
      const text = (words.textContent ?? "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      out.push({
        type,
        text,
        x: parseNum(words.getAttribute("default-x")),
        y: parseNum(words.getAttribute("default-y")),
        justify: (words.getAttribute("justify") ?? "").trim().toLowerCase(),
        valign: (words.getAttribute("valign") ?? "").trim().toLowerCase(),
        fontSize: parseNum(words.getAttribute("font-size")),
      });
    }
  }
  return out;
}

function isPageLike(credit: EngravedCreditWords): boolean {
  return (
    credit.type === "page" ||
    credit.type === "page number" ||
    PAGE_NUMBER_ONLY.test(credit.text)
  );
}

/** Large centered (or large title) credit: the engraved piece name. */
export function pickEngravedPieceTitle(credits: EngravedCreditWords[]): string | null {
  const candidates = credits.filter((c) => {
    if (c.type === "composer" || c.type === "arranger" || c.type === "rights" || c.type === "copyright") {
      return false;
    }
    if (isPageLike(c) || c.valign === "bottom") return false;
    if (c.justify === "right") return false;
    if (c.fontSize == null || c.fontSize < LARGE_TITLE_FONT) return false;
    if (isJunkSubtitle(c.text)) return false;
    const centered =
      c.justify === "center" ||
      c.type === "title" ||
      (c.x != null && c.x >= 400 && c.x <= 850);
    return centered;
  });
  candidates.sort((a, b) => (b.fontSize ?? 0) - (a.fontSize ?? 0) || (b.y ?? 0) - (a.y ?? 0));
  return candidates[0] ? cleanText(candidates[0].text) : null;
}

/** Right-side name: credit-type=composer, else justify=right or a high default-x. */
export function pickEngravedComposer(credits: EngravedCreditWords[]): string | null {
  const typed = credits.find((c) => c.type === "composer" && !isJunkSubtitle(c.text));
  if (typed) return cleanText(typed.text);

  const right = credits.filter((c) => {
    if (c.type === "title" || c.type === "subtitle" || c.type === "rights" || c.type === "copyright") {
      return false;
    }
    if (isPageLike(c) || c.valign === "bottom") return false;
    if (isJunkSubtitle(c.text)) return false;
    if (c.fontSize != null && c.fontSize >= LARGE_TITLE_FONT) return false;
    if (c.justify === "right") return true;
    if (c.type === "arranger") return c.x == null || c.x >= RIGHT_SIDE_X;
    return c.x != null && c.x >= RIGHT_SIDE_X;
  });
  right.sort((a, b) => (b.y ?? 0) - (a.y ?? 0));
  return right[0] ? cleanText(right[0].text) : null;
}

/**
 * Piece title, series line and composer from page-1 credits, independent of
 * whether OSMD's own parser saw justify/credit-type attributes.
 */
export function resolveEngravedScoreHeader(
  credits: EngravedCreditWords[],
  titles: {
    workTitle?: string | null;
    movementTitle?: string | null;
    creditTitle?: string | null;
  },
): EngravedScoreHeader {
  const piece = pickEngravedPieceTitle(credits);
  const completedMeta = preferEngravedCreditTitle(
    titles.workTitle || titles.movementTitle,
    titles.creditTitle,
  );
  const title = piece || completedMeta || null;
  // Only treat the chosen display title as a duplicate. The series name often
  // lives in movement-title / credit-type=title and must remain available as
  // the left-hand subtitle once the piece name becomes the title.
  const allowTitleType = Boolean(title && normalizeTitle(titles.creditTitle) !== normalizeTitle(title));
  const subtitle = extractEngravedSubtitle(
    credits,
    { workTitle: title, movementTitle: null, creditTitle: title },
    { allowTitleType },
  );
  const safeSubtitle =
    subtitle && !isJunkSubtitle(subtitle, [title]) ? subtitle : null;
  const composer = pickEngravedComposer(credits);
  return { title, subtitle: safeSubtitle, composer };
}

export function readEngravedScoreHeaderFromDoc(doc: Document): EngravedScoreHeader {
  return resolveEngravedScoreHeader(readPageOneCreditWords(doc), readMusicXmlTitleFields(doc));
}

export function readEngravedSubtitleFromDoc(doc: Document): string | null {
  return readEngravedScoreHeaderFromDoc(doc).subtitle;
}

/**
 * Show the engraved subtitle on the left, opposite the composer (OSMD's
 * lyricist slot). Clear any subtitle OSMD parsed from credits so copyright
 * or a duplicate title cannot appear centered under the score title.
 */
export function applyEngravedSubtitleToOsmd(
  sheet: { LyricistString?: string; Lyricist?: unknown; Subtitle?: unknown },
  subtitle: string | null,
): void {
  if (subtitle) sheet.LyricistString = subtitle;
  else sheet.Lyricist = undefined;
  sheet.Subtitle = undefined;
}

/** Apply the engraved piece title, composer and left-hand series line. */
export function applyEngravedHeaderToOsmd(
  sheet: {
    TitleString?: string;
    ComposerString?: string;
    LyricistString?: string;
    Lyricist?: unknown;
    Subtitle?: unknown;
  },
  header: EngravedScoreHeader | null | undefined,
): void {
  if (!header) {
    applyEngravedSubtitleToOsmd(sheet, null);
    return;
  }
  if (header.title) sheet.TitleString = header.title;
  if (header.composer) sheet.ComposerString = header.composer;
  applyEngravedSubtitleToOsmd(sheet, header.subtitle);
}