import { existsSync, readFileSync } from 'node:fs';

/** An inline link or image target found in Markdown, with its 1-based line. */
export interface MarkdownLink {
  readonly target: string;
  readonly line: number;
}

/** A Markdown table: its header cells and body rows (the `---` row left out). */
export interface MarkdownTable {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Lines outside fenced code blocks, with their 1-based numbers. */
function proseLines(markdown: string): { readonly text: string; readonly line: number }[] {
  const out: { text: string; line: number }[] = [];
  let fence: string | undefined;
  markdown.split('\n').forEach((text, i) => {
    const marker = FENCE.exec(text)?.[1];
    if (marker !== undefined) {
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      return;
    }
    if (fence === undefined) out.push({ text, line: i + 1 });
  });
  return out;
}

/** Inline link and image targets, `[text](target)`, outside code blocks and code spans. */
export function markdownLinks(markdown: string): MarkdownLink[] {
  return proseLines(markdown).flatMap(({ text, line }) =>
    Array.from(text.replace(/`[^`]*`/g, '').matchAll(/\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g), (m) => ({ target: m[1] ?? '', line })),
  );
}

/** The anchors GitHub gives the headings of a Markdown file, with `-1`, `-2` … for repeats. */
export function headingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const { text } of proseLines(markdown)) {
    const heading = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(text)?.[1];
    if (heading === undefined) continue;
    const slug = heading
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
      .replace(/ /g, '-');
    const n = seen.get(slug) ?? 0;
    anchors.add(n === 0 ? slug : `${slug}-${n}`);
    seen.set(slug, n + 1);
  }
  return anchors;
}

/** Every table outside code blocks. Cells are trimmed; an escaped `\|` stays inside its cell. */
export function markdownTables(markdown: string): MarkdownTable[] {
  const tables: { header: string[]; rows: string[][] }[] = [];
  let current: { header: string[]; rows: string[][] } | undefined;
  for (const { text } of proseLines(markdown)) {
    if (!text.trimStart().startsWith('|')) {
      current = undefined;
      continue;
    }
    const cells = text
      .trim()
      .replace(/^\||\|$/g, '')
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim());
    if (current === undefined) tables.push((current = { header: cells, rows: [] }));
    else if (!cells.every((cell) => /^:?-+:?$/.test(cell))) current.rows.push(cells);
  }
  return tables;
}

/**
 * Relative links in the Markdown file at `file` that do not resolve: a missing file or folder, or an
 * anchor that no heading of the target Markdown file has. Links with a scheme (`https:`, `mailto:`) are
 * not checked, and neither are anchors into files that are not Markdown. An anchor with a malformed
 * `%` escape is reported, not thrown.
 */
export function brokenLinks(file: URL): string[] {
  const problems: string[] = [];
  for (const { target, line } of markdownLinks(readFileSync(file, 'utf8'))) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    const hash = target.indexOf('#');
    const path = hash < 0 ? target : target.slice(0, hash);
    const anchor = hash < 0 ? '' : decodeAnchor(target.slice(hash + 1));
    const resolved = path === '' ? file : new URL(path, file);
    if (anchor === undefined) problems.push(`line ${line}: ${target} has a malformed % escape in its anchor`);
    else if (!existsSync(resolved)) problems.push(`line ${line}: ${target} does not exist`);
    else if (anchor !== '' && resolved.pathname.endsWith('.md') && !headingAnchors(readFileSync(resolved, 'utf8')).has(anchor)) {
      problems.push(`line ${line}: ${target} has no such heading`);
    }
  }
  return problems;
}

/** A link anchor with its `%` escapes decoded, or `undefined` when one is malformed (such as `#50%`). */
function decodeAnchor(anchor: string): string | undefined {
  try {
    return decodeURIComponent(anchor);
  } catch {
    return undefined;
  }
}
