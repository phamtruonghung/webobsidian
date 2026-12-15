// Pure logic for the Issue mind map (FR-25). No DOM, no clock: callers pass `today`.
import type { IssueRecord, TaskRecord } from './api';
import { columnIdFor, findKeyBlock, normaliseStatus, serializeValue, writeFrontmatterKeys } from './tasks';

// 'root' is an invisible container (never rendered); 'issues' / 'tasks' are the two far-left corner nodes.
export type NodeKind = 'root' | 'issues' | 'tasks' | 'issue' | 'task';

export interface Progress {
  done: number;
  total: number;
}

export interface MindNode {
  id: string; // vault path for issue/task; '__root__' / '__issues__' / '__tasks__' for virtual nodes
  kind: NodeKind;
  title: string;
  record: IssueRecord | TaskRecord | null;
  children: MindNode[];
  progress: Progress; // over ALL descendant tasks (unfiltered data)
  cycle: boolean; // true when this task's `parent` edge closed a cycle and was cut
}

export const ROOT_ID = '__root__';
export const ISSUES_ID = '__issues__';
export const TASKS_ID = '__tasks__';

/** The two visible corner nodes (virtual, no note behind them). */
export function isCorner(n: MindNode): boolean {
  return n.kind === 'issues' || n.kind === 'tasks';
}

export type CardStatus = 'open' | 'in-progress' | 'blocked' | 'done' | 'unknown';

/** Status id used for the whole-card colour: canonical id, or 'unknown' for anything else. Corners have none. */
export function cardStatus(n: MindNode): CardStatus | null {
  let id: string;
  if (n.kind === 'task') id = columnIdFor(n.record as TaskRecord);
  else if (n.kind === 'issue') id = normaliseStatus((n.record as IssueRecord).statusRaw);
  else return null;
  return id === 'open' || id === 'in-progress' || id === 'blocked' || id === 'done' ? id : 'unknown';
}

function isDoneTask(t: TaskRecord): boolean {
  return columnIdFor(t) === 'done';
}

function byTitleThenPath(a: MindNode, b: MindNode): number {
  return a.title.localeCompare(b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Hidden root → [Issues corner → issues → tasks, Tasks corner → unplaced tasks]. Every task is mapped. FR-25.1. */
export function buildForest(issues: IssueRecord[], tasks: TaskRecord[]): MindNode {
  const issueByPath = new Map(issues.map((i) => [i.path, i]));
  const included = [...tasks].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const taskByPath = new Map(included.map((t) => [t.path, t]));

  // Resolved parent edges (task -> task), then cut cycles at the closing edge.
  const parentOf = new Map<string, string | null>();
  for (const t of included) {
    parentOf.set(t.path, t.parent && taskByPath.has(t.parent) ? t.parent : null);
  }
  const cyclic = new Set<string>();
  const state = new Map<string, 'visiting' | 'done'>();
  for (const t of included) {
    const walk: string[] = [];
    let cur: string | null = t.path;
    while (cur && state.get(cur) !== 'done') {
      if (state.get(cur) === 'visiting') {
        const closing = walk[walk.length - 1];
        parentOf.set(closing, null);
        cyclic.add(closing);
        break;
      }
      state.set(cur, 'visiting');
      walk.push(cur);
      cur = parentOf.get(cur) ?? null;
    }
    for (const p of walk) state.set(p, 'done');
  }

  const mk = (id: string, kind: NodeKind, title: string, record: IssueRecord | TaskRecord | null): MindNode => ({
    id,
    kind,
    title,
    record,
    children: [],
    progress: { done: 0, total: 0 },
    cycle: false,
  });
  const taskNodes = new Map<string, MindNode>();
  for (const t of included) {
    const n = mk(t.path, 'task', t.title, t);
    n.cycle = cyclic.has(t.path);
    taskNodes.set(t.path, n);
  }
  const issueNodes = new Map<string, MindNode>();
  for (const i of issues) issueNodes.set(i.path, mk(i.path, 'issue', i.title, i));
  const issuesCorner = mk(ISSUES_ID, 'issues', 'Issues', null);
  const tasksCorner = mk(TASKS_ID, 'tasks', 'Tasks', null);
  const root = mk(ROOT_ID, 'root', 'Root', null);

  for (const t of included) {
    const node = taskNodes.get(t.path)!;
    const p = parentOf.get(t.path);
    if (p) taskNodes.get(p)!.children.push(node);
    else if (t.issue && issueNodes.has(t.issue)) issueNodes.get(t.issue)!.children.push(node);
    else tasksCorner.children.push(node);
  }

  const finish = (n: MindNode): Progress => {
    n.children.sort(byTitleThenPath);
    let done = 0;
    let total = 0;
    for (const c of n.children) {
      const p = finish(c);
      done += p.done;
      total += p.total;
      if (c.kind === 'task') {
        total += 1;
        if (isDoneTask(c.record as TaskRecord)) done += 1;
      }
    }
    n.progress = { done, total };
    return n.progress;
  };

  issuesCorner.children = [...issueNodes.values()];
  root.children = [issuesCorner, tasksCorner];
  finish(root);
  return root;
}

/** Undirected, deduped `related` pairs (a < b); both ends must be present issues; no self-loops. */
export function relatedEdges(issues: IssueRecord[]): { a: string; b: string }[] {
  const present = new Set(issues.map((i) => i.path));
  const seen = new Set<string>();
  const out: { a: string; b: string }[] = [];
  for (const i of issues) {
    for (const r of i.related) {
      if (r === i.path || !present.has(r)) continue;
      const [a, b] = i.path < r ? [i.path, r] : [r, i.path];
      const key = `${a}\u0000${b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ a, b });
    }
  }
  return out.sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
}

// ---------------------------------------------------------------- layout

export interface LayoutOpts {
  colWidth: number; // node width
  colGap: number; // horizontal gap between columns
  nodeHeight: number;
  rowGap: number; // vertical gap between rows
}

export interface PositionedNode {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
  node: MindNode;
}

export interface LayoutEdge {
  from: string;
  to: string;
  x1: number; // right-middle of parent
  y1: number;
  x2: number; // left-middle of child
  y2: number;
}

export interface Layout {
  nodes: PositionedNode[];
  edges: LayoutEdge[];
  bounds: { x: number; y: number; width: number; height: number };
}

export const DEFAULT_LAYOUT_OPTS: LayoutOpts = { colWidth: 220, colGap: 56, nodeHeight: 44, rowGap: 12 };

/** Left→right tidy tree: one row per visible leaf, parents centred on their children. */
export function layoutForest(
  forest: MindNode,
  collapsed: ReadonlySet<string>,
  opts: LayoutOpts = DEFAULT_LAYOUT_OPTS,
): Layout {
  const nodes: PositionedNode[] = [];
  const edges: LayoutEdge[] = [];
  const step = opts.nodeHeight + opts.rowGap;
  let row = 0;

  // The hidden root is never emitted and draws no edges; its children start at depth 0.
  const place = (n: MindNode, depth: number): PositionedNode => {
    const kids = collapsed.has(n.id) ? [] : n.children;
    const placedKids = kids.map((c) => place(c, depth + 1));
    let y: number;
    if (placedKids.length === 0) y = row++ * step;
    else y = (placedKids[0].y + placedKids[placedKids.length - 1].y) / 2;
    const p: PositionedNode = {
      id: n.id,
      x: depth * (opts.colWidth + opts.colGap),
      y,
      w: opts.colWidth,
      h: opts.nodeHeight,
      depth,
      node: n,
    };
    nodes.push(p);
    for (const k of placedKids) {
      edges.push({ from: p.id, to: k.id, x1: p.x + p.w, y1: p.y + p.h / 2, x2: k.x, y2: k.y + k.h / 2 });
    }
    return p;
  };
  if (forest.kind === 'root') forest.children.forEach((c) => place(c, 0));
  else place(forest, 0);

  let maxX = 0;
  let maxY = 0;
  for (const n of nodes) {
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + n.h);
  }
  return { nodes, edges, bounds: { x: 0, y: 0, width: maxX, height: maxY } };
}

// ---------------------------------------------------------------- filtering

/**
 * Title filter keeps matching nodes + their ancestors (+ every descendant of a
 * match); `hideDone` drops done tasks with their subtrees but keeps issues.
 * Progress is carried over from the unfiltered nodes.
 */
export function filterForest(forest: MindNode, opts: { q?: string; hideDone?: boolean }): MindNode {
  const q = (opts.q ?? '').trim().toLowerCase();
  const hideDone = !!opts.hideDone;
  if (!q && !hideDone) return forest;

  const walk = (n: MindNode, inMatch: boolean): MindNode | null => {
    if (hideDone && n.kind === 'task' && isDoneTask(n.record as TaskRecord)) return null;
    const matched = n.kind !== 'root' && !isCorner(n) && !!q && n.title.toLowerCase().includes(q);
    const keepAll = !q || inMatch || matched;
    const kids: MindNode[] = [];
    for (const c of n.children) {
      const k = walk(c, keepAll);
      if (k) kids.push(k);
    }
    if (n.kind !== 'root' && !isCorner(n) && !keepAll && kids.length === 0) return null;
    return { ...n, children: kids };
  };
  return walk(forest, false) ?? { ...forest, children: [] };
}

/** Paths of the note behind `node` and all its descendants (virtual nodes excluded) — cascade delete. */
export function descendantPaths(node: MindNode): string[] {
  const out: string[] = [];
  const walk = (n: MindNode) => {
    if (n.kind === 'issue' || n.kind === 'task') out.push(n.id);
    n.children.forEach(walk);
  };
  walk(node);
  return out;
}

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
