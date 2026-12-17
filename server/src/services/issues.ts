import type { ParsedNote } from './markdown.js';
import { isTemplatePath, normaliseStatus, scalarToField, linkTarget, rawLink, resolveBodyLinks, blockedByRawFrom, resolveBlockedBy } from './tasks.js';

/**
 * Issues (PRD FR-25) — pure logic over `type: issue` notes, no I/O.
 * `related` links stay RAW in the index (`relatedRaw`); resolveIssueRelated()
 * fills `related` with resolved paths at request time.
 */
export interface IssueRecord {
  path: string;
  title: string;
  status: string;
  statusRaw: string | null;
  related: string[]; // resolved vault paths, deduped, self dropped (request time)
  relatedRaw: string[]; // raw link strings as written
  links: string[]; // body wikilinks resolved to vault paths, deduped, self dropped, unresolved dropped (request time)
  linksRaw: string[]; // body wikilink targets as written
  blockedBy: string[]; // resolved vault paths of `blocked_by`/`depends_on` links (request time)
  blockedByRaw: string[]; // wikilinks found in `blocked_by`/`depends_on`, as written
  tags: string[];
  created: string | null;
  updated: string | null;
}

export function issueRecordFrom(rel: string, note: ParsedNote): IssueRecord | null {
  const type = note.frontmatter?.type;
  if (typeof type !== 'string' || type.trim().toLowerCase() !== 'issue') return null;
  if (isTemplatePath(rel)) return null;

  const { status, statusRaw } = normaliseStatus(note.frontmatter?.status);
  const rv = note.frontmatter?.related;
  const items: unknown[] = Array.isArray(rv) ? rv : rv === undefined || rv === null ? [] : [rv];
  // `related: [[a]]` unquoted parses as [['a']] — a single nested entry is one link.
  const entries =
    Array.isArray(rv) && rv.length > 0 && rv.every((x) => Array.isArray(x) && x.length === 1 && typeof x[0] === 'string')
      ? rv.map((x) => `[[${(x as string[])[0]}]]`)
      : items.map((x) => rawLink(x));
  const relatedRaw = entries.filter((x): x is string => typeof x === 'string' && linkTarget(x) !== null);
  return {
    path: rel,
    title: note.title,
    status,
    statusRaw,
    related: [],
    relatedRaw,
    links: [],
    linksRaw: [...(note.links ?? [])],
    blockedBy: [],
    blockedByRaw: blockedByRawFrom(note.frontmatter),
    tags: note.tags,
    created: scalarToField(note.frontmatter?.created),
    updated: scalarToField(note.frontmatter?.updated),
  };
}

/** Resolve `related` per request: dedupe, drop self, drop targets that are not issues. */
export function resolveIssues(
  issues: IssueRecord[],
  resolve: (target: string) => string | undefined,
): IssueRecord[] {
  const known = new Set(issues.map((i) => i.path));
  return issues.map((i) => {
    const seen = new Set<string>();
    for (const raw of i.relatedRaw) {
      const t = linkTarget(raw);
      const p = t ? resolve(t) : undefined;
      if (p && p !== i.path && known.has(p)) seen.add(p);
    }
    return { ...i, related: [...seen], links: resolveBodyLinks(i.path, i.linksRaw, resolve),
      blockedBy: resolveBlockedBy(i.path, i.blockedByRaw, resolve),
    };
  });
}
