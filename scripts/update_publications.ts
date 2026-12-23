#!/usr/bin/env -S quarto run
/**
 * Automatically pulls publications from OpenAlex using ORCID and regenerates
 * publications.qmd in house citation style, preserving custom news/blog notes
 * and metadata overrides from publications_extras.yml.
 *
 * Usage:
 *   quarto run scripts/update_publications.ts
 *   quarto run scripts/update_publications.ts --input path/to/openalex.json
 */

interface ExtraConfig {
  note?: string;
  year?: number;
  volume?: string;
  issue?: string;
  pages?: string;
  venue?: string;
  italicize_venue?: boolean;
  equal_contribution_count?: number;
  footnote?: string;
  title?: string;
}

interface Config {
  orcid: string;
  email: string;
  author_display: string;
  include_preprints: boolean;
  exclude_dois: string[];
  exclude_sources: string[];
  italicize_species: string[];
  journal_renames: Record<string, string>;
  extras: Record<string, ExtraConfig>;
}

interface OpenAlexAuthorship {
  raw_author_name?: string;
  author?: {
    display_name?: string;
    orcid?: string | null;
  };
}

interface OpenAlexWork {
  id: string;
  doi?: string | null;
  title?: string | null;
  publication_year?: number | null;
  publication_date?: string | null;
  type?: string | null;
  biblio?: {
    volume?: string | null;
    issue?: string | null;
    first_page?: string | null;
    last_page?: string | null;
  };
  primary_location?: {
    source?: {
      display_name?: string | null;
    } | null;
  } | null;
  authorships?: OpenAlexAuthorship[];
}

function unquote(val: string): string {
  const s = val.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return s;
}

function parseScalar(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  return unquote(trimmed);
}

function splitKeyValue(line: string): [string, string] | null {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ":") {
      return [line.slice(0, i), line.slice(i + 1)];
    }
  }
  return null;
}

/**
 * Minimal zero-dependency YAML parser for publications_extras.yml.
 * Supports top-level scalars, string lists, flat string maps, and 2-level maps.
 */
function parseExtrasYaml(text: string): Config {
  const cfg: Config = {
    orcid: "0000-0003-0927-2734",
    email: "R.Dunn2@exeter.ac.uk",
    author_display: "Dunn RE",
    include_preprints: false,
    exclude_dois: [],
    exclude_sources: [],
    italicize_species: [],
    journal_renames: {},
    extras: {},
  };

  let section: string | null = null;
  let currentDoi: string | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();

    if (indent === 0) {
      currentDoi = null;
      const kv = splitKeyValue(line);
      if (!kv) continue;
      const key = kv[0].trim();
      const rest = kv[1].trim();

      if (rest === "") {
        section = key;
      } else {
        section = null;
        const val = parseScalar(rest);
        if (key === "orcid") cfg.orcid = String(val);
        else if (key === "email") cfg.email = String(val);
        else if (key === "author_display") cfg.author_display = String(val);
        else if (key === "include_preprints") cfg.include_preprints = Boolean(val);
      }
      continue;
    }

    if (indent === 2 && section) {
      if (line.startsWith("- ")) {
        const item = unquote(line.slice(2));
        if (section === "exclude_dois") cfg.exclude_dois.push(item.toLowerCase());
        else if (section === "exclude_sources") cfg.exclude_sources.push(item.toLowerCase());
        else if (section === "italicize_species") cfg.italicize_species.push(item);
      } else {
        const kv = splitKeyValue(line);
        if (!kv) continue;
        const key = unquote(kv[0]);
        const rest = kv[1].trim();

        if (section === "journal_renames") {
          cfg.journal_renames[key] = unquote(rest);
        } else if (section === "extras") {
          currentDoi = key.toLowerCase();
          if (!cfg.extras[currentDoi]) cfg.extras[currentDoi] = {};
        }
      }
      continue;
    }

    if (indent >= 4 && section === "extras" && currentDoi) {
      const kv = splitKeyValue(line);
      if (!kv) continue;
      const key = kv[0].trim();
      const val = parseScalar(kv[1]);
      (cfg.extras[currentDoi] as Record<string, unknown>)[key] = val;
    }
  }

  return cfg;
}

function normalizePunctuation(s: string): string {
  return s
    .replace(/[\u2010\u2011\u2012]/g, "-")
    .replace(/\u00A0/g, " ")
    .replace(/\u200B/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const SURNAME_PARTICLES = new Set([
  "le", "la", "de", "del", "della", "van", "von", "di", "da", "dos", "das",
  "du", "des", "st", "st.", "san", "santa",
]);

const COMPOUND_SURNAMES: Record<string, string> = {
  "rodriguez fillol": "Rodriguez Fillol",
  "jivan shah": "Jivan Shah",
  "fabre barroso": "Fabre Barroso",
};

function initialsFromGivenParts(parts: string[]): string {
  let out = "";
  for (const part of parts) {
    const cleaned = part.replace(/\./g, "").trim();
    if (!cleaned) continue;
    // If already all-caps initials like "AJ" or "MA", keep as-is
    if (/^[A-Z]{1,4}$/.test(cleaned)) {
      out += cleaned;
    } else {
      // Split hyphenated first names like "Laura-Li" -> "LL"
      for (const sub of cleaned.split("-")) {
        if (sub.length > 0) out += sub[0].toUpperCase();
      }
    }
  }
  return out;
}

function formatAuthor(
  authorship: OpenAlexAuthorship,
  targetOrcid: string,
  authorDisplay: string,
): { text: string; isSelf: boolean } {
  const orcidUrl = (authorship.author?.orcid || "").toLowerCase();
  const raw = normalizePunctuation(
    authorship.raw_author_name || authorship.author?.display_name || "",
  );

  const isSelf =
    (orcidUrl !== "" && orcidUrl.endsWith(targetOrcid.toLowerCase())) ||
    /\bdunn\b/i.test(raw) && /\br(uth|\.)/i.test(raw);

  if (isSelf) {
    return { text: authorDisplay, isSelf: true };
  }

  if (!raw) return { text: "", isSelf: false };

  const tokens = raw.split(" ").filter(Boolean);
  if (tokens.length === 1) {
    return { text: tokens[0], isSelf: false };
  }

  // Check for known two-word compound surnames at the end
  if (tokens.length >= 3) {
    const lastTwo = `${tokens[tokens.length - 2]} ${tokens[tokens.length - 1]}`.toLowerCase();
    if (COMPOUND_SURNAMES[lastTwo]) {
      const surname = COMPOUND_SURNAMES[lastTwo];
      const initials = initialsFromGivenParts(tokens.slice(0, -2));
      return { text: `${surname} ${initials}`.trim(), isSelf: false };
    }
  }

  // Check for surname particle before the last token (e.g., "Matthieu Le Corre")
  let surnameStart = tokens.length - 1;
  if (
    tokens.length >= 3 &&
    SURNAME_PARTICLES.has(tokens[tokens.length - 2].toLowerCase())
  ) {
    surnameStart = tokens.length - 2;
  }

  const surname = tokens.slice(surnameStart).join(" ");
  const given = tokens.slice(0, surnameStart);
  const initials = initialsFromGivenParts(given);

  return { text: `${surname} ${initials}`.trim(), isSelf: false };
}

function cleanDoi(doiUrl?: string | null): string {
  if (!doiUrl) return "";
  return doiUrl
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
    .trim();
}

function formatTitle(title: string, species: string[]): string {
  let t = normalizePunctuation(title).replace(/\.+$/, "");
  // Strip any stray HTML/italic tags returned by OpenAlex and re-apply cleanly
  t = t.replace(/<\/?i>/gi, "*").replace(/<\/?em>/gi, "*");

  for (const sp of species) {
    // Only italicize if not already wrapped in *...*
    const escaped = sp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<!\\*)\\b(${escaped})\\b(?!\\*)`, "g");
    t = t.replace(re, "*$1*");
  }
  return t;
}

function formatCitation(work: OpenAlexWork, cfg: Config): {
  year: number;
  sortDate: string;
  isPreprint: boolean;
  markdown: string;
} {
  const doi = cleanDoi(work.doi);
  const doiKey = doi.toLowerCase();
  const extra = cfg.extras[doiKey] || {};

  const year = extra.year ?? work.publication_year ?? 0;
  const sortDate = work.publication_date || `${year}-01-01`;
  const isPreprint = work.type === "preprint";

  const eqCount = extra.equal_contribution_count ?? 0;
  const formattedAuthors = (work.authorships || []).map((a, idx) => {
    const { text, isSelf } = formatAuthor(a, cfg.orcid, cfg.author_display);
    const base = isSelf ? `**${text}**` : text;
    return idx < eqCount ? `${base}\\*` : base;
  }).filter(Boolean);

  const authorsStr = formattedAuthors.join(", ");
  const titleStr = formatTitle(extra.title ?? work.title ?? "Untitled", cfg.italicize_species);

  const rawVenue = extra.venue ?? work.primary_location?.source?.display_name ?? "";
  const renamedVenue = cfg.journal_renames[rawVenue] ?? rawVenue;
  const italicizeVenue = extra.italicize_venue ?? true;

  const bib = work.biblio || {};
  const volume = extra.volume !== undefined ? extra.volume : (bib.volume || "");
  const issue = extra.issue !== undefined ? extra.issue : (bib.issue || "");

  let pages = "";
  if (extra.pages !== undefined) {
    pages = extra.pages;
  } else if (bib.first_page) {
    pages =
      bib.last_page && bib.last_page !== bib.first_page
        ? `${bib.first_page}-${bib.last_page}`
        : bib.first_page;
  }

  let venuePart = "";
  if (renamedVenue) {
    venuePart = italicizeVenue ? `*${renamedVenue}*.` : `${renamedVenue}.`;
  }

  let bibPart = "";
  if (volume && issue && pages) {
    bibPart = `${volume} (${issue}): ${pages}.`;
  } else if (volume && pages) {
    bibPart = `${volume}: ${pages}.`;
  } else if (volume && issue) {
    bibPart = `${volume} (${issue}).`;
  } else if (volume) {
    bibPart = `${volume}.`;
  } else if (pages && italicizeVenue) {
    bibPart = `${pages}.`;
  }

  const doiPart = doi ? `[doi.org/${doi}](https://doi.org/${doi}).` : "";
  const footnotePart = extra.footnote ? ` ${extra.footnote}` : "";

  const pieces = [
    `${authorsStr}.`,
    `(${year})`,
    `${titleStr}.`,
    venuePart,
    bibPart,
    doiPart,
  ].filter(Boolean);

  let md = `${pieces.join(" ")}${footnotePart}`;
  if (extra.note) {
    md += `\n\n${extra.note}`;
  }

  return { year, sortDate, isPreprint, markdown: md };
}

async function fetchOpenAlexWorks(orcid: string, email: string): Promise<OpenAlexWork[]> {
  const all: OpenAlexWork[] = [];
  let page = 1;
  const perPage = 200;

  while (true) {
    const url =
      `https://api.openalex.org/works?filter=author.orcid:https://orcid.org/${orcid}` +
      `&per-page=${perPage}&page=${page}&sort=publication_date:desc`;

    const resp = await fetch(url, {
      headers: {
        "User-Agent": `ruthedunn-website (mailto:${email})`,
        "Accept": "application/json",
      },
    });

    if (!resp.ok) {
      throw new Error(`OpenAlex API returned HTTP ${resp.status}: ${await resp.text()}`);
    }

    const data = await resp.json();
    const results: OpenAlexWork[] = data.results || [];
    all.push(...results);

    if (results.length < perPage) break;
    page += 1;
  }

  return all;
}

async function main() {
  const args = Deno.args;
  let inputFile: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--input" && args[i + 1]) {
      inputFile = args[i + 1];
      i++;
    }
  }

  const yamlText = await Deno.readTextFile("publications_extras.yml");
  const cfg = parseExtrasYaml(yamlText);

  let works: OpenAlexWork[];
  if (inputFile) {
    const raw = JSON.parse(await Deno.readTextFile(inputFile));
    works = raw.results || raw;
  } else {
    works = await fetchOpenAlexWorks(cfg.orcid, cfg.email);
  }

  const excludedTypes = new Set(["dataset", "peer-review", "erratum", "dissertation"]);
  if (!cfg.include_preprints) {
    excludedTypes.add("preprint");
  }

  const seenDois = new Set<string>();
  const kept: OpenAlexWork[] = [];

  for (const w of works) {
    const type = (w.type || "").toLowerCase();
    if (excludedTypes.has(type)) continue;
    if (!["article", "review", "book-chapter", "preprint", "other"].includes(type)) continue;

    const src = (w.primary_location?.source?.display_name || "").toLowerCase();
    if (cfg.exclude_sources.some((s) => src.includes(s))) continue;

    const doiKey = cleanDoi(w.doi).toLowerCase();
    if (doiKey && cfg.exclude_dois.includes(doiKey)) continue;
    if (doiKey && seenDois.has(doiKey)) continue;
    if (doiKey) seenDois.add(doiKey);

    kept.push(w);
  }

  const formatted = kept.map((w) => formatCitation(w, cfg));

  const preprints = formatted
    .filter((f) => f.isPreprint)
    .sort((a, b) => b.sortDate.localeCompare(a.sortDate));

  const published = formatted
    .filter((f) => !f.isPreprint)
    .sort((a, b) => {
      if (b.year !== a.year) return b.year - a.year;
      return b.sortDate.localeCompare(a.sortDate);
    });

  const byYear = new Map<number, string[]>();
  for (const item of published) {
    if (!byYear.has(item.year)) byYear.set(item.year, []);
    byYear.get(item.year)!.push(item.markdown);
  }

  const lines: string[] = [
    "---",
    'title: "Publications"',
    "format: html",
    "---",
    "",
    "<!-- Automatically generated by scripts/update_publications.ts from OpenAlex (ORCID: " +
      cfg.orcid +
      "). -->",
    "<!-- To add news links, overrides, or toggle preprints, edit publications_extras.yml and run `quarto run scripts/update_publications.ts`. -->",
    "",
    "Please get in touch if you struggle to access any of these articles and I'll try and help.",
    "",
  ];

  if (preprints.length > 0) {
    lines.push("### Preprints", "");
    for (const p of preprints) {
      lines.push(p.markdown, "");
    }
  }

  const years = [...byYear.keys()].sort((a, b) => b - a);
  for (const yr of years) {
    lines.push(`### ${yr}`, "");
    for (const entry of byYear.get(yr)!) {
      lines.push(entry, "");
    }
  }

  const output = lines.join("\n").trimEnd() + "\n";
  await Deno.writeTextFile("publications.qmd", output);
  console.log(
    `Updated publications.qmd with ${published.length} published works` +
      (preprints.length > 0 ? ` and ${preprints.length} preprints` : "") +
      ".",
  );
}

await main();
