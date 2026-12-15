// Pure helpers for the Issue network view (FR-25): frontmatter edits + note templates. No DOM, no clock.
import type { IssueRecord } from './api';
import { findKeyBlock, normaliseStatus, serializeValue, writeFrontmatterKeys } from './tasks';

/** Folder holding the most issues (ties: alphabetical); 'Issues' when there are none. */
export function defaultIssueFolder(issues: IssueRecord[]): string {
  const counts = new Map<string, number>();
  for (const i of issues) {
    const idx = i.path.lastIndexOf('/');
    const dir = idx === -1 ? '' : i.path.slice(0, idx);
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [dir, n] of counts) {
    if (best === null || n > counts.get(best)! || (n === counts.get(best)! && dir < best)) best = dir;
  }
  return best ?? 'Issues';
}

// ---------------------------------------------------------------- links

const stripMd = (p: string) => p.replace(/\.md$/i, '');

/** `Issues/foo.md` → `[[Issues/foo]]` */
export function wikilinkFor(path: string): string {
  return `[[${stripMd(path)}]]`;
}

/** Target part of a raw link: strips `[[ ]]`, `|alias`, `#heading`, `^block`, `.md`, leading `./` or `/`. */
export function linkTarget(raw: string): string {
  let s = raw.trim();
  const m = /^!?\[\[([\s\S]*)\]\]$/.exec(s);
  if (m) s = m[1];
  s = s.split('|')[0].split('#')[0].split('^')[0].trim();
  return stripMd(s.replace(/^\.?\//, ''));
}

/** True iff `raw` (any Obsidian form) refers to the note at `path`: by full path or by basename. */
export function linkRefersTo(raw: string, path: string): boolean {
  const t = linkTarget(raw).toLowerCase();
  if (!t) return false;
  const full = stripMd(path).toLowerCase();
  return t === full || t === full.slice(full.lastIndexOf('/') + 1);
}

/** Append a link to `target` unless one already refers to it. */
export function addRelated(relatedRaw: string[], targetPath: string): string[] {
  if (relatedRaw.some((r) => linkRefersTo(r, targetPath))) return [...relatedRaw];
  return [...relatedRaw, wikilinkFor(targetPath)];
}

/** Drop every link that refers to `target` (basename, path, alias or heading form). */
export function removeRelated(relatedRaw: string[], targetPath: string): string[] {
  return relatedRaw.filter((r) => !linkRefersTo(r, targetPath));
}

// ---------------------------------------------------------------- frontmatter reads

const unquote = (s: string): string => {
  const t = s.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'")))) {
    if (t[0] === '"') {
      try {
        return JSON.parse(t) as string;
      } catch {
        /* fall through */
      }
    }
    return t.slice(1, -1);
  }
  return t;
};

/**
 * Raw string values of a top-level frontmatter list key, read from the note text itself
 * (block list, inline `[a, b]` or a scalar). Returns [] when the key is absent.
 */
export function readFrontmatterList(content: string, key: string): string[] {
  const text = content.startsWith('﻿') ? content.slice(1) : content;
  const lines = text.split(/\r?\n/);
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) return [];
  const close = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)[ \t]*$/.test(l));
  if (close === -1) return [];
  const front = lines.slice(1, close);
  const block = findKeyBlock(front, key);
  if (!block) return [];
  const first = front[block.start].slice(key.length + 1).trim();
  if (first.startsWith('[')) {
    // inline flow list; links contain `]]`, so split on commas outside quotes/brackets
    const inner = first.replace(/^\[/, '').replace(/\]\s*$/, '');
    const out: string[] = [];
    let cur = '';
    let quote = '';
    let depth = 0;
    for (const ch of inner) {
      if (quote) {
        if (ch === quote) quote = '';
        cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === '[') {
        depth++;
        cur += ch;
      } else if (ch === ']') {
        depth--;
        cur += ch;
      } else if (ch === ',' && depth <= 0) {
        out.push(cur);
        cur = '';
      } else cur += ch;
    }
    out.push(cur);
    return out.map(unquote).filter(Boolean);
  }
  if (first) return [unquote(first)];
  return front
    .slice(block.start + 1, block.end)
    .map((l) => /^\s*-\s+(.*)$/.exec(l)?.[1])
    .filter((v): v is string => v !== undefined)
    .map(unquote)
    .filter(Boolean);
}

// ---------------------------------------------------------------- frontmatter writes

/**
 * Block-list write-back: `key:\n  - "[[…]]"`. Same surgery guarantees as
 * setTaskStatus (only that key's block + `updated:` change). An empty list
 * removes the key entirely (and leaves the note untouched if it was absent).
 */
export function setFrontmatterList(content: string, key: string, values: string[], today: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) throw new Error(`invalid frontmatter key: ${key}`);
  if (values.length === 0 && !new RegExp(`^${key}:`, 'm').test(content)) return content;
  const lines = values.length ? [`${key}:`, ...values.map((v) => `  - ${JSON.stringify(v)}`)] : [];
  return writeFrontmatterKeys(content, [{ key, lines }], today);
}

/** Rename write-back: only `title:` + `updated:` change. */
export function setFrontmatterTitle(content: string, title: string, today: string): string {
  return writeFrontmatterKeys(content, [{ key: 'title', value: oneLine(title), afterKey: 'type' }], today);
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Frontmatter + `# title` body for a note created from the mind map (FR-25.5). */
export function newNoteContent(opts: {
  kind: 'issue' | 'task';
  title: string;
  issueLink?: string;
  parentLink?: string;
  today: string;
}): string {
  const title = oneLine(opts.title);
  const fm = [`type: ${opts.kind}`, `title: ${serializeValue(title)}`, `status: ${normaliseStatus('open')}`];
  if (opts.kind === 'task') {
    if (opts.issueLink) fm.push(`issue: ${serializeValue(opts.issueLink)}`);
    if (opts.parentLink) fm.push(`parent: ${serializeValue(opts.parentLink)}`);
  }
  fm.push(`created: ${opts.today}`, `updated: ${opts.today}`);
  return `---\n${fm.join('\n')}\n---\n\n# ${title}\n`;
}
