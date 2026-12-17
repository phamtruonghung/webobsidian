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

/** Remove only the `[[…]]` occurrences that point at `path`; everything else stays. */
function stripMatchingLinks(item: string, path: string): string {
  return item.replace(/\[\[([^\]]*)\]\]/g, (m, inner: string) => {
    const t = inner.split('|')[0].split('#')[0].trim();
    return t && linkMatchesPath(t, path) ? '' : m;
  });
}

/** Conservative cleanup after a link removal: collapse spaces, trim edge whitespace and `,` `;` `—` leftovers. */
function tidy(s: string): string {
  return s
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/^(?:[\s,;]|—)+/, '')
    .replace(/(?:[\s,;]|—)+$/, '');
}

export function removeBlocker(content: string, blockerPath: string, today: string): string {
  let out = content;
  for (const key of ['blocked_by', 'depends_on']) {
    const cur = readList(out, key);
    let changed = false;
    const next: string[] = [];
    for (const i of cur) {
      if (!itemLinks(i, blockerPath)) {
        next.push(i);
        continue;
      }
      changed = true;
      const kept = tidy(stripMatchingLinks(i, blockerPath));
      if (/[\p{L}\p{N}]|\[\[/u.test(kept)) next.push(kept);
    }
    if (changed) out = setFrontmatterList(out, key, next, today);
  }
  return out;
}
