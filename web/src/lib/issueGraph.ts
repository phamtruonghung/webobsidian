// Pure graph model for the Issue network view (FR-25). No DOM, no clock.
import { normaliseStatus } from './tasks';

export type GraphStatus = 'open' | 'in-progress' | 'blocked' | 'done' | 'unknown';
export type EdgeKind = 'task-issue' | 'task-parent' | 'related' | 'link';
export type DepKind = 'depends';

export interface IssueInput {
  path: string;
  title: string;
  statusRaw: string | null;
  related: string[]; // resolved vault paths
  links?: string[]; // resolved body-link paths
  blockedBy?: string[]; // resolved paths of blockers of this note
}
export interface TaskInput {
  path: string;
  title: string;
  statusRaw: string | null;
  issue: string | null; // resolved
  parent: string | null; // resolved
  links?: string[];
  blockedBy?: string[]; // resolved paths of blockers of this note
}

export interface GraphNode {
  id: string;
  kind: 'issue' | 'task';
  title: string;
  statusId: GraphStatus;
  deg: number;
  blockScore: number; // not-done nodes transitively blocked by this one
  depCycle: boolean; // part of a dependency cycle
}
export interface GraphEdge {
  source: string;
  target: string;
  kind: EdgeKind;
}
/** source = blocker, target = blocked. */
export interface DepEdge {
  source: string;
  target: string;
  kind: DepKind;
}
export interface IssueGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  deps: DepEdge[];
}
export interface GraphFilter {
  folder?: string;
  q?: string;
  hideDone?: boolean;
  depsOnly?: boolean;
}

/** Canonical status id of a raw frontmatter status; anything non-canonical is 'unknown'. */
export function graphStatus(statusRaw: string | null): GraphStatus {
  const id = normaliseStatus(statusRaw);
  return id === 'open' || id === 'in-progress' || id === 'blocked' || id === 'done' ? id : 'unknown';
}

const RANK: Record<EdgeKind, number> = { 'task-issue': 0, 'task-parent': 1, related: 2, link: 3 };

function withDeg(nodes: GraphNode[], edges: GraphEdge[], deps: DepEdge[]): IssueGraph {
  const deg = new Map<string, number>();
  for (const e of edges) {
    deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
    deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
  }
  return { nodes: nodes.map((n) => ({ ...n, deg: deg.get(n.id) ?? 0 })), edges, deps };
}

export function buildIssueGraph(issues: IssueInput[], tasks: TaskInput[]): IssueGraph {
  const nodes: GraphNode[] = [];
  const ids = new Set<string>();
  for (const i of issues) {
    if (ids.has(i.path)) continue;
    ids.add(i.path);
    nodes.push({ id: i.path, kind: 'issue', title: i.title, statusId: graphStatus(i.statusRaw), deg: 0, blockScore: 0, depCycle: false });
  }
  for (const t of tasks) {
    if (ids.has(t.path)) continue;
    ids.add(t.path);
    nodes.push({ id: t.path, kind: 'task', title: t.title, statusId: graphStatus(t.statusRaw), deg: 0, blockScore: 0, depCycle: false });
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
  const depSeen = new Set<string>();
  const deps: DepEdge[] = [];
  const addDep = (blocker: string, blocked: string) => {
    if (blocker === blocked || !ids.has(blocker) || !ids.has(blocked)) return;
    const key = `${blocker}\u0000${blocked}`;
    if (depSeen.has(key)) return;
    depSeen.add(key);
    deps.push({ source: blocker, target: blocked, kind: 'depends' });
  };
  for (const t of tasks) for (const b of t.blockedBy ?? []) addDep(b, t.path);
  for (const i of issues) for (const b of i.blockedBy ?? []) addDep(b, i.path);
  const g = withDeg(nodes, [...best.values()], deps);
  return { ...g, nodes: scoreDeps(g.nodes, deps) };
}

/** Fill blockScore (not-done nodes transitively downstream, done nodes neither counted nor traversed) and depCycle. */
function scoreDeps(nodes: GraphNode[], deps: DepEdge[]): GraphNode[] {
  const adj = new Map<string, string[]>();
  for (const d of deps) {
    const a = adj.get(d.source);
    if (a) a.push(d.target);
    else adj.set(d.source, [d.target]);
  }
  const done = new Set(nodes.filter((n) => n.statusId === 'done').map((n) => n.id));
  return nodes.map((n) => {
    if (!adj.has(n.id)) return { ...n, blockScore: 0, depCycle: false };
    let blockScore = 0;
    if (!done.has(n.id)) {
      const seen = new Set<string>([n.id]);
      const stack = [...(adj.get(n.id) ?? [])];
      while (stack.length) {
        const x = stack.pop()!;
        if (seen.has(x) || done.has(x)) continue;
        seen.add(x);
        blockScore++;
        stack.push(...(adj.get(x) ?? []));
      }
    }
    // cycle: n reachable again from its own successors (any status)
    let depCycle = false;
    const seen = new Set<string>();
    const stack = [...(adj.get(n.id) ?? [])];
    while (stack.length && !depCycle) {
      const x = stack.pop()!;
      if (x === n.id) depCycle = true;
      else if (!seen.has(x)) {
        seen.add(x);
        stack.push(...(adj.get(x) ?? []));
      }
    }
    return { ...n, blockScore, depCycle };
  });
}

const statusOrder = (n: GraphNode) => (n.statusId === 'done' ? 2 : n.statusId === 'in-progress' ? 0 : 1);

/** Top blockers: score > 0; score desc, then in-progress, other not-done, done last, then title. */
export function topBlockers(graph: IssueGraph, n: number): GraphNode[] {
  return graph.nodes
    .filter((x) => x.blockScore > 0)
    .sort((a, b) => b.blockScore - a.blockScore || statusOrder(a) - statusOrder(b) || a.title.localeCompare(b.title))
    .slice(0, Math.max(0, n));
}

/**
 * Filter order: (1) folder — drops ISSUE nodes whose path is not under the folder prefix (tasks kept);
 * (2) hideDone — drops done TASK nodes (issues stay); (3) q — keeps title matches plus their 1-hop
 * neighbours, computed on the graph after steps 1-2. Edges survive only if both ends survive; deg is recomputed.
 */
export function filterIssueGraph(graph: IssueGraph, f: GraphFilter): IssueGraph {
  let nodes = graph.nodes;
  let edges = graph.edges;
  let deps = graph.deps ?? [];
  const prune = (keep: (n: GraphNode) => boolean) => {
    nodes = nodes.filter(keep);
    const ids = new Set(nodes.map((n) => n.id));
    edges = edges.filter((e) => ids.has(e.source) && ids.has(e.target));
    deps = deps.filter((e) => ids.has(e.source) && ids.has(e.target));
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
  if (f.depsOnly) {
    const ends = new Set<string>();
    for (const d of deps) {
      ends.add(d.source);
      ends.add(d.target);
    }
    prune((n) => ends.has(n.id));
  }
  return withDeg(nodes, edges, deps);
}

/** Node ids: blockers first (blockScore desc), then issues first (deg desc), then tasks (deg desc); ties by id. */
export function labelPriority(graph: IssueGraph): string[] {
  return [...graph.nodes]
    .sort(
      (a, b) =>
        (b.blockScore > 0 ? b.blockScore : 0) - (a.blockScore > 0 ? a.blockScore : 0) ||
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
