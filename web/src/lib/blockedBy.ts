// Pure helpers to edit task/issue dependency frontmatter (`blocked_by`, `depends_on`).
import { readFrontmatterList, setFrontmatterList } from './mindmap';

const stripMd = (p: string) => p.replace(/\.md$/i, '');

/** Every `[[…]]` target in a value, alias and heading stripped. */
export function wikiTargets(value: string): string[] {
  const out: string[] = [];
  for (const m of value.matchAll(/\[\[([^\]]*)\]\]/g)) {
    const t = m[1].split('|')[0].split('#')[0].trim();
    if (t) out.push(t);
  }
  return out;
}

/** Target equals the path without .md, or its basename without .md (case-insensitive). */
export function linkMatchesPath(target: string, path: string): boolean {
  const t = stripMd(target.trim()).toLowerCase();
  const full = stripMd(path.trim()).toLowerCase();
  return t === full || t === full.slice(full.lastIndexOf('/') + 1);
}

// Unquoted `key: [[a]]` is a YAML nested array; the flow-list reader hands back `[a]` — restore the link.
const readList = (content: string, key: string) =>
  readFrontmatterList(content, key).map((i) => (/^\[[^[\]]+\]$/.test(i) ? `[${i}]` : i));

const itemLinks = (item: string, path: string) => wikiTargets(item).some((t) => linkMatchesPath(t, path));

export function addBlocker(content: string, blockerPath: string, today: string): string {
  const cur = readList(content, 'blocked_by');
  if (cur.some((i) => itemLinks(i, blockerPath))) return content;
  return setFrontmatterList(content, 'blocked_by', [...cur, `[[${stripMd(blockerPath)}]]`], today);
}

export function removeBlocker(content: string, blockerPath: string, today: string): string {
  let out = content;
  for (const key of ['blocked_by', 'depends_on']) {
    const cur = readList(out, key);
    const next = cur.filter((i) => !itemLinks(i, blockerPath));
    if (next.length !== cur.length) out = setFrontmatterList(out, key, next, today);
  }
  return out;
}
