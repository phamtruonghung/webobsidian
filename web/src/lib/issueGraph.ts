// Pure graph model for the Issue network view (FR-25). No DOM, no clock.
import { normaliseStatus } from './tasks';

export type GraphStatus = 'open' | 'in-progress' | 'blocked' | 'done' | 'unknown';
export type EdgeKind = 'task-issue' | 'task-parent' | 'related' | 'link';

export interface IssueInput {
  path: string;
  title: string;
  statusRaw: string | null;
  related: string[]; // resolved vault paths
  links?: string[]; // resolved body-link paths
}
export interface TaskInput {
  path: string;
  title: string;
  statusRaw: string | null;
  issue: string | null; // resolved
  parent: string | null; // resolved
  links?: string[];
}

export interface GraphNode {
  id: string;
  kind: 'issue' | 'task';
  title: string;
  statusId: GraphStatus;
  deg: number;
}
export interface GraphEdge {
  source: string;
  target: string;
  kind: EdgeKind;
}
export interface IssueGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}
export interface GraphFilter {
  folder?: string;
  q?: string;
  hideDone?: boolean;
}

/** Canonical status id of a raw frontmatter status; anything non-canonical is 'unknown'. */
export function graphStatus(statusRaw: string | null): GraphStatus {
  const id = normaliseStatus(statusRaw);
  return id === 'open' || id === 'in-progress' || id === 'blocked' || id === 'done' ? id : 'unknown';
}

const RANK: Record<EdgeKind, number> = { 'task-issue': 0, 'task-parent': 1, related: 2, link: 3 };

function withDeg(nodes: GraphNode[], edges: GraphEdge[]): IssueGraph {
  const deg = new Map<string, number>();
  for (const e of edges) {
    deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
    deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
  }
  return { nodes: nodes.map((n) => ({ ...n, deg: deg.get(n.id) ?? 0 })), edges };
}

export function buildIssueGraph(issues: IssueInput[], tasks: TaskInput[]): IssueGraph {
  const nodes: GraphNode[] = [];
  const ids = new Set<string>();
  for (const i of issues) {
    if (ids.has(i.path)) continue;
    ids.add(i.path);
    nodes.push({ id: i.path, kind: 'issue', title: i.title, statusId: graphStatus(i.statusRaw), deg: 0 });
  }
  for (const t of tasks) {
    if (ids.has(t.path)) continue;
    ids.add(t.path);
    nodes.push({ id: t.path, kind: 'task', title: t.title, statusId: graphStatus(t.statusRaw), deg: 0 });
  }
  const best = new Map<string, GraphEdge>();
  const add = (a: string | null | undefined, b: string | null | undefined, kind: EdgeKind) => {
    if (!a || !b || a === b || !ids.has(a) || !ids.has(b)) return;
    const [source, target] = a < b ? [a, b] : [b, a];
    const key = `${source}\u0000${target}`;
    const cur = best.get(key);
    if (!cur || RANK[kind] < RANK[cur.kind]) best.set(key, { source, target, kind });
  };
  for (const t of tasks) {
    add(t.path, t.issue, 'task-issue');
    add(t.path, t.parent, 'task-parent');
    for (const l of t.links ?? []) add(t.path, l, 'link');
  }
  for (const i of issues) {
    for (const r of i.related) add(i.path, r, 'related');
    for (const l of i.links ?? []) add(i.path, l, 'link');
  }
  return withDeg(nodes, [...best.values()]);
}

/**
 * Filter order: (1) folder — drops ISSUE nodes whose path is not under the folder prefix (tasks kept);
 * (2) hideDone — drops done TASK nodes (issues stay); (3) q — keeps title matches plus their 1-hop
 * neighbours, computed on the graph after steps 1-2. Edges survive only if both ends survive; deg is recomputed.
 */
export function filterIssueGraph(graph: IssueGraph, f: GraphFilter): IssueGraph {
  let nodes = graph.nodes;
  let edges = graph.edges;
  const prune = (keep: (n: GraphNode) => boolean) => {
    nodes = nodes.filter(keep);
    const ids = new Set(nodes.map((n) => n.id));
    edges = edges.filter((e) => ids.has(e.source) && ids.has(e.target));
  };
  const folder = f.folder?.replace(/^\/+|\/+$/g, '');
  if (folder) prune((n) => n.kind === 'task' || n.id === folder || n.id.startsWith(folder + '/'));
  if (f.hideDone) prune((n) => !(n.kind === 'task' && n.statusId === 'done'));
  const q = f.q?.trim().toLowerCase();
  if (q) {
    const keep = new Set<string>();
    for (const n of nodes) if (n.title.toLowerCase().includes(q)) keep.add(n.id);
    const matched = new Set(keep);
    for (const e of edges) {
      if (matched.has(e.source)) keep.add(e.target);
      if (matched.has(e.target)) keep.add(e.source);
    }
    prune((n) => keep.has(n.id));
  }
  return withDeg(nodes, edges);
}

/** Node ids: issues first (deg desc), then tasks (deg desc); ties by id. */
export function labelPriority(graph: IssueGraph): string[] {
  return [...graph.nodes]
    .sort(
      (a, b) =>
        (a.kind === b.kind ? 0 : a.kind === 'issue' ? -1 : 1) ||
        b.deg - a.deg ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map((n) => n.id);
}

/** labelPriority with hovered then selected ids moved to the front (ids not in the graph ignored). */
export function labelOrder(
  graph: IssueGraph,
  opts: { hovered?: string | null; selected?: string | null } = {},
): string[] {
  const base = labelPriority(graph);
  const front = [opts.hovered, opts.selected].filter(
    (id, i, a): id is string => !!id && base.includes(id) && a.indexOf(id) === i,
  );
  return [...front, ...base.filter((id) => !front.includes(id))];
}
