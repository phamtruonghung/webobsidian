import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import { useStore, type ContextMenuItem } from '../lib/store';
import { api, type IssueRecord, type TaskRecord } from '../lib/api';
import { CANONICAL_STATUSES, columnIdFor, isOverdue, normaliseStatus, setTaskStatus, todayISO } from '../lib/tasks';
import { slugify, uniqueNotePath } from '../lib/templates';
import { findNode } from '../lib/tree';
import { themedPopupHost } from '../lib/theme';
import {
  DEFAULT_LAYOUT_OPTS,
  addRelated,
  buildForest,
  cardStatus,
  descendantPaths,
  newNoteContent,
  readFrontmatterList,
  removeRelated,
  setFrontmatterList,
  setFrontmatterTitle,
  wikilinkFor,
  defaultIssueFolder,
  filterForest,
  isCorner,
  layoutForest,
  relatedEdges,
  type MindNode,
  type PositionedNode,
} from '../lib/mindmap';

const ISSUE_FOLDER_KEY = 'wo.mindmap.issueFolder';
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.5;
const ARC_MAX = 44; // related arcs bulge left of the issue column, inside the root→issue gap

interface Transform {
  x: number;
  y: number;
  k: number;
}

/** Write actions (FR-25.5) handed to NodeCard. */
export interface MindMapActions {
  onAddChild?: (node: MindNode) => void; // `+` on issue ("Add task") / task ("Add subtask")
  onMenu?: (node: MindNode, e: ReactMouseEvent) => void; // `⋯` button / right-click
  onToggleDone?: (node: MindNode, done: boolean) => void; // status checkbox
  onRename?: (node: MindNode) => void; // double-click on the title
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function statusIdOf(node: MindNode): string {
  if (node.kind === 'task') return columnIdFor(node.record as TaskRecord);
  if (node.kind === 'issue') return normaliseStatus((node.record as IssueRecord).statusRaw);
  return 'open';
}

function statusClass(id: string): string {
  return ['open', 'in-progress', 'blocked', 'done'].includes(id) ? id : 'unknown';
}

/** `related` links from the content just read; cached list only if the file has none parseable. */
function currentRelated(content: string, issue: IssueRecord): string[] {
  const fresh = readFrontmatterList(content, 'related');
  return fresh.length > 0 || !/^related:/m.test(content) ? fresh : [...issue.relatedRaw];
}

function readIssueFolder(): string | null {
  try {
    return localStorage.getItem(ISSUE_FOLDER_KEY);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- node card

interface NodeCardProps extends MindMapActions {
  p: PositionedNode;
  collapsed: boolean;
  selected: boolean;
  relatedHover: boolean;
  today: string;
  onSelect: (id: string) => void;
  onToggleCollapse: (id: string) => void;
  onOpen: (path: string) => void;
  onHover: (id: string | null) => void;
}

const NodeCard = memo(function NodeCard({
  p,
  collapsed,
  selected,
  relatedHover,
  today,
  onSelect,
  onToggleCollapse,
  onOpen,
  onHover,
  onAddChild,
  onMenu,
  onToggleDone,
  onRename,
}: NodeCardProps) {
  const n = p.node;
  const openTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(openTimer.current), []);
  const style = { left: p.x, top: p.y, width: p.w, height: p.h };
  const hasKids = n.children.length > 0;

  if (n.kind === 'root' || isCorner(n)) {
    return (
      <div
        className={`mindmap-card mindmap-card-virtual kind-${n.kind} ${selected ? 'is-selected' : ''}`}
        style={style}
        tabIndex={0}
        data-node-id={n.id}
        data-node-kind={n.kind}
        onClick={() => onSelect(n.id)}
      >
        <span className="mindmap-title mindmap-title-static">{n.title}</span>
        {isCorner(n) && <span className="mindmap-count">{n.children.length}</span>}
        {hasKids && (
          <button
            type="button"
            className="mindmap-collapse"
            data-action="toggle-collapse"
            title={collapsed ? 'Expand' : 'Collapse'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapse(n.id);
            }}
          >
            {collapsed ? '▸' : '▾'}
          </button>
        )}
      </div>
    );
  }

  const task = n.kind === 'task' ? (n.record as TaskRecord) : null;
  const sid = statusIdOf(n);
  const overdue = !!task && isOverdue(task, today);
  const showProgress = n.progress.total > 0;
  return (
    <div
      className={`mindmap-card kind-${n.kind} status-${cardStatus(n) ?? 'unknown'} ${selected ? 'is-selected' : ''} ${relatedHover ? 'is-related-hover' : ''} ${
        sid === 'done' ? 'is-done' : ''
      }`}
      style={style}
      tabIndex={0}
      data-node-id={n.id}
      data-node-kind={n.kind}
      data-status={cardStatus(n) ?? 'unknown'}
      data-path={n.id}
      onClick={() => onSelect(n.id)}
      onMouseEnter={() => onHover(n.id)}
      onMouseLeave={() => onHover(null)}
      onContextMenu={(e) => {
        if (!onMenu) return;
        e.preventDefault();
        onMenu(n, e);
      }}
    >
      <input
        type="checkbox"
        className="mindmap-check"
        data-action="toggle-done"
        checked={sid === 'done'}
        title="Mark done"
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => onToggleDone?.(n, e.target.checked)}
      />
      <span className={`mindmap-dot status-${statusClass(sid)}`} title={sid} />
      <button
        type="button"
        className="mindmap-title"
        title={n.id}
        onClick={() => {
          // Delay so a double-click (rename) can cancel the open.
          window.clearTimeout(openTimer.current);
          openTimer.current = window.setTimeout(() => onOpen(n.id), 250);
        }}
        onDoubleClick={() => {
          window.clearTimeout(openTimer.current);
          onRename?.(n);
        }}
      >
        {n.title}
      </button>
      {n.cycle && (
        <span className="mindmap-cycle" title="parent cycle">
          ⚠
        </span>
      )}
      <span className="mindmap-meta">
        {showProgress && (
          <span className="mindmap-progress" title="done / total subtasks">
            {n.progress.done}/{n.progress.total}
          </span>
        )}
        {task?.priority && <span className="task-badge task-priority">{task.priority}</span>}
        {task?.due && <span className={`mindmap-due ${overdue ? 'is-overdue' : ''}`}>{task.due}</span>}
      </span>
      <span className="mindmap-actions">
        <button
          type="button"
          className="mindmap-act"
          data-action="add-child"
          title={n.kind === 'issue' ? 'Add task' : 'Add subtask'}
          onClick={(e) => {
            e.stopPropagation();
            onAddChild?.(n);
          }}
        >
          +
        </button>
        <button
          type="button"
          className="mindmap-act"
          data-action="menu"
          title="More"
          onClick={(e) => {
            e.stopPropagation();
            onMenu?.(n, e);
          }}
        >
          ⋯
        </button>
      </span>
      {hasKids && (
        <button
          type="button"
          className="mindmap-collapse"
          data-action="toggle-collapse"
          title={collapsed ? 'Expand' : 'Collapse'}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCollapse(n.id);
          }}
        >
          {collapsed ? '▸' : '▾'}
        </button>
      )}
    </div>
  );
});

// ---------------------------------------------------------------- inline input + picker

function InlineInput({
  testId,
  placeholder,
  initial = '',
  className,
  style,
  onCommit,
  onCancel,
}: {
  testId: string;
  placeholder?: string;
  initial?: string;
  className?: string;
  style?: React.CSSProperties;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    const v = value.trim();
    if (commit && v) onCommit(v);
    else onCancel();
  };
  return (
    <input
      className={`text-input mindmap-inline ${className ?? ''}`}
      style={style}
      autoFocus
      placeholder={placeholder}
      value={value}
      data-testid={testId}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') finish(false);
      }}
      onBlur={() => finish(false)}
    />
  );
}

function LinkPicker({
  candidates,
  onPick,
  onClose,
}: {
  candidates: IssueRecord[];
  onPick: (target: IssueRecord) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? candidates.filter((c) => c.title.toLowerCase().includes(needle)) : candidates;
  }, [candidates, q]);
  return createPortal(
    <div
      className="mindmap-picker-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="mindmap-picker" data-testid="mindmap-link-picker" role="dialog" aria-label="Link related issue">
        <input
          className="text-input"
          autoFocus
          placeholder="Filter issues…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            else if (e.key === 'Enter' && shown.length > 0) onPick(shown[0]);
          }}
        />
        <div className="mindmap-picker-list">
          {shown.length === 0 && <div className="mindmap-picker-empty">No matching issues</div>}
          {shown.map((c) => (
            <button
              key={c.path}
              type="button"
              className="mindmap-picker-option"
              data-testid="mindmap-link-option"
              data-path={c.path}
              onClick={() => onPick(c)}
            >
              {c.title}
            </button>
          ))}
        </div>
      </div>
    </div>,
    themedPopupHost(),
  );
}

// ---------------------------------------------------------------- view

export default function MindMapView() {
  const openFile = useStore((s) => s.openFile);
  const notify = useStore((s) => s.notify);
  const openContextMenu = useStore((s) => s.openContextMenu);

  const [newIssueOpen, setNewIssueOpen] = useState(false);
  const [addingFor, setAddingFor] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [linkSource, setLinkSource] = useState<IssueRecord | null>(null);

  const [issues, setIssues] = useState<IssueRecord[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [loaded, setLoaded] = useState(false);

  const [folderDraft, setFolderDraft] = useState('');
  const [folder, setFolder] = useState('');
  const [q, setQ] = useState('');
  const [hideDone, setHideDone] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [issueFolderPref, setIssueFolderPref] = useState<string | null>(readIssueFolder);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const tf = useRef<Transform>({ x: 24, y: 24, k: 1 });
  const raf = useRef(0);
  const fitted = useRef(false);
  const moved = useRef(false); // user panned/zoomed since the last fit: stop auto-refitting on resize
  const folderRef = useRef(folder);
  folderRef.current = folder;
  const taskPathsRef = useRef<ReadonlySet<string>>(new Set());
  taskPathsRef.current = new Set(tasks.map((t) => t.path));

  // ----- data
  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const f = folderRef.current;
      const res = await api.issues(f || undefined);
      setIssues(res.issues);
      setTasks(res.tasks);
      setLoaded(true);
    } catch (e: unknown) {
      setLoadError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [folder, refresh]);

  // Auto-refresh (debounced) when a watched note changes — same filter as TasksView.
  useEffect(() => {
    let timer: number | undefined;
    const onFs = (e: Event) => {
      const p: string | undefined = (e as CustomEvent).detail?.path;
      if (!p || !/\.(md|markdown)$/i.test(p)) return;
      // `GET /api/issues?folder=` filters issues only; tasks are always ALL, so a
      // cross-folder task edit must still refresh the map.
      if (folder && !(p === folder || p.startsWith(`${folder}/`)) && !taskPathsRef.current.has(p)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 500);
    };
    window.addEventListener('wo-fs', onFs);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('wo-fs', onFs);
    };
  }, [folder, refresh]);

  // ----- derived (memoised)
  const today = useMemo(() => todayISO(), []);
  const forest = useMemo(() => buildForest(issues, tasks), [issues, tasks]);
  const filtered = useMemo(() => filterForest(forest, { q, hideDone }), [forest, q, hideDone]);
  const layout = useMemo(() => layoutForest(filtered, collapsed, DEFAULT_LAYOUT_OPTS), [filtered, collapsed]);
  const edges = useMemo(() => relatedEdges(issues), [issues]);
  const issueDefault = useMemo(() => defaultIssueFolder(issues), [issues]);
  const issueFolder = issueFolderPref ?? issueDefault;

  const posById = useMemo(() => new Map(layout.nodes.map((n) => [n.id, n])), [layout]);
  const neighbours = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const e of edges) {
      if (!m.has(e.a)) m.set(e.a, new Set());
      if (!m.has(e.b)) m.set(e.b, new Set());
      m.get(e.a)!.add(e.b);
      m.get(e.b)!.add(e.a);
    }
    return m;
  }, [edges]);
  const arcs = useMemo(() => {
    const out: { key: string; a: string; b: string; d: string }[] = [];
    for (const e of edges) {
      const pa = posById.get(e.a);
      const pb = posById.get(e.b);
      if (!pa || !pb) continue;
      const y1 = pa.y + pa.h / 2;
      const y2 = pb.y + pb.h / 2;
      const bulge = Math.min(ARC_MAX, 14 + Math.abs(y2 - y1) * 0.08);
      const x = pa.x;
      out.push({
        key: `${e.a}|${e.b}`,
        a: e.a,
        b: e.b,
        d: `M ${x} ${y1} C ${x - bulge} ${y1}, ${x - bulge} ${y2}, ${x} ${y2}`,
      });
    }
    return out;
  }, [edges, posById]);
  const hoverSet = hoverId ? neighbours.get(hoverId) : undefined;

  // ----- pan / zoom (direct DOM, rAF-batched)
  const applyTransform = useCallback(() => {
    if (raf.current) return;
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      const { x, y, k } = tf.current;
      if (canvasRef.current) canvasRef.current.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
    });
  }, []);

  const zoomAt = useCallback(
    (factor: number, cx: number, cy: number) => {
      const t = tf.current;
      moved.current = true;
      const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, t.k * factor));
      const r = k / t.k;
      t.x = cx - (cx - t.x) * r;
      t.y = cy - (cy - t.y) * r;
      t.k = k;
      applyTransform();
    },
    [applyTransform],
  );

  const zoomCentre = useCallback(
    (factor: number) => {
      const v = viewportRef.current;
      if (v) zoomAt(factor, v.clientWidth / 2, v.clientHeight / 2);
    },
    [zoomAt],
  );

  const fit = useCallback(() => {
    const v = viewportRef.current;
    if (!v) return;
    const { width, height } = layout.bounds; // card extents (x + colWidth, y + nodeHeight), origin 0,0
    const vw = v.clientWidth;
    const vh = v.clientHeight;
    if (!width || !height || !vw || !vh) return;
    const pad = 32;
    const k = Math.min(1, Math.max(MIN_ZOOM, Math.min((vw - pad * 2) / width, (vh - pad * 2) / height)));
    tf.current = { k, x: (vw - width * k) / 2, y: (vh - height * k) / 2 };
    moved.current = false;
    applyTransform();
  }, [layout, applyTransform]);
  const fitRef = useRef(fit);
  fitRef.current = fit;

  // Fit once, the first time data is on screen.
  useEffect(() => {
    if (!loaded || fitted.current || layout.nodes.length === 0) return;
    fitted.current = true;
    fit();
  }, [loaded, layout, fit]);

  // Until the user pans/zooms, keep the map fitted as the viewport settles/resizes (sidebar toggles, window).
  useEffect(() => {
    const v = viewportRef.current;
    if (!v || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (fitted.current && !moved.current) fitRef.current();
    });
    ro.observe(v);
    return () => ro.disconnect();
  }, []);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  // Wheel must be non-passive to preventDefault (page/trackpad back-swipe).
  useEffect(() => {
    const v = viewportRef.current;
    if (!v) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const r = v.getBoundingClientRect();
        zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
      } else {
        moved.current = true;
        tf.current.x -= e.deltaX;
        tf.current.y -= e.deltaY;
        applyTransform();
      }
    };
    v.addEventListener('wheel', onWheel, { passive: false });
    return () => v.removeEventListener('wheel', onWheel);
  }, [zoomAt, applyTransform]);

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef(0);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Portal children (link picker) bubble here through the React tree: ignore them, or the
    // pointer capture below would retarget their click to the viewport.
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (
      (e.target as HTMLElement).closest(
        '.mindmap-card, .mindmap-inline, .mindmap-toolbar, .mindmap-zoom, .mindmap-picker, .mindmap-overlay',
      )
    )
      return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    pinch.current = 0;
    setSelectedId(null);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch.current > 0 && dist > 0) {
        const r = e.currentTarget.getBoundingClientRect();
        zoomAt(dist / pinch.current, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
      }
      pinch.current = dist;
      return;
    }
    moved.current = true;
    tf.current.x += e.clientX - prev.x;
    tf.current.y += e.clientY - prev.y;
    applyTransform();
  };
  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    pinch.current = 0;
  };

  // ----- callbacks handed to cards (stable so memo works)
  const onToggleCollapse = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const onOpen = useCallback((path: string) => openFile(path), [openFile]);

  // ----- write actions (FR-25.5). Handlers read the latest state through a ref so they stay stable.
  const L = useRef({
    issues,
    tasks,
    forest,
    issueFolder,
    posById,
    notify,
    openFile,
    openContextMenu,
  });
  L.current = { issues, tasks, forest, issueFolder, posById, notify, openFile, openContextMenu };

  /** read → transform → write(version). Returns false (after notify) on failure. */
  const mutate = useCallback(async (path: string, title: string, action: string, fn: (c: string) => string) => {
    try {
      const r = await api.read(path);
      const next = fn(r.content);
      if (next !== r.content) await api.write(path, next, r.version);
      return true;
    } catch (e: unknown) {
      L.current.notify(`${action} "${title}": ${errorMessage(e)}`);
      return false;
    }
  }, []);

  const findNodeById = useCallback((id: string): MindNode | null => {
    const walk = (n: MindNode): MindNode | null => {
      if (n.id === id) return n;
      for (const c of n.children) {
        const f = walk(c);
        if (f) return f;
      }
      return null;
    };
    return walk(L.current.forest);
  }, []);

  /** Nearest issue above a task, walking the forest. */
  const ancestorIssue = useCallback((id: string): string | null => {
    const walk = (n: MindNode, issue: string | null): string | null | undefined => {
      if (n.id === id) return issue;
      const next = n.kind === 'issue' ? n.id : issue;
      for (const c of n.children) {
        const f = walk(c, next);
        if (f !== undefined) return f;
      }
      return undefined;
    };
    return walk(L.current.forest, null) ?? null;
  }, []);

  const createNode = useCallback(
    async (parent: MindNode | null, title: string) => {
      const { issueFolder: iFolder, issues: allIssues, tasks: allTasks } = L.current;
      const kind = parent ? 'task' : 'issue';
      try {
        await useStore.getState().loadTree();
        const tree = useStore.getState().tree;
        const known = new Set([...allIssues.map((i) => i.path), ...allTasks.map((t) => t.path)].map((p) => p.toLowerCase()));
        const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
        const folder = parent ? dirOf(parent.id) : iFolder.replace(/^\/+|\/+$/g, '');
        const base = slugify(title) || 'untitled';
        const path = uniqueNotePath(folder, base, (p) => known.has(p.toLowerCase()) || !!findNode(tree, p));
        let issueLink: string | undefined;
        let parentLink: string | undefined;
        if (parent?.kind === 'issue') issueLink = wikilinkFor(parent.id);
        else if (parent) {
          parentLink = wikilinkFor(parent.id);
          const ai = ancestorIssue(parent.id);
          if (ai) issueLink = wikilinkFor(ai);
        }
        await api.write(path, newNoteContent({ kind, title, issueLink, parentLink, today: todayISO() }));
        if (parent) setCollapsed((prev) => (prev.has(parent.id) ? new Set([...prev].filter((x) => x !== parent.id)) : prev));
        await useStore.getState().loadTree();
        await refresh();
        setSelectedId(path);
      } catch (e: unknown) {
        L.current.notify(`Create "${title}": ${errorMessage(e)}`);
        void refresh();
      }
    },
    [ancestorIssue, refresh],
  );

  const setStatus = useCallback(
    async (node: MindNode, status: string) => {
      await mutate(node.id, node.title, 'Set status', (c) => setTaskStatus(c, status, todayISO()));
      await refresh();
    },
    [mutate, refresh],
  );

  const renameNode = useCallback(
    async (node: MindNode, title: string) => {
      await mutate(node.id, node.title, 'Rename', (c) => setFrontmatterTitle(c, title, todayISO()));
      await refresh();
    },
    [mutate, refresh],
  );

  const deleteNode = useCallback(
    async (node: MindNode) => {
      // Menu handlers receive a node from the filtered tree; delete must always count
      // and remove the FULL subtree (hidden done tasks / filtered-out descendants too).
      const full = findNodeById(node.id) ?? node;
      const paths = descendantPaths(full);
      const msg =
        paths.length === 1
          ? `Delete "${full.title}"? It will be moved to the trash.`
          : `Delete "${full.title}" and its descendants? ${paths.length} notes will be moved to the trash.`;
      if (!window.confirm(msg)) return;
      for (const p of paths) {
        try {
          await api.remove(p);
        } catch (e: unknown) {
          L.current.notify(`Delete "${full.title}": ${errorMessage(e)}`);
          break;
        }
      }
      await useStore.getState().loadTree();
      await refresh();
    },
    [findNodeById, refresh],
  );

  const linkIssues = useCallback(
    async (source: IssueRecord, target: IssueRecord) => {
      setLinkSource(null);
      await mutate(source.path, source.title, 'Link', (c) =>
        setFrontmatterList(c, 'related', addRelated(currentRelated(c, source), target.path), todayISO()),
      );
      await refresh();
    },
    [mutate, refresh],
  );

  const unlinkIssues = useCallback(
    async (source: IssueRecord, other: IssueRecord) => {
      for (const [a, b] of [
        [source, other],
        [other, source],
      ] as const) {
        await mutate(a.path, a.title, 'Unlink', (c) => {
          const cur = currentRelated(c, a);
          const next = removeRelated(cur, b.path);
          return next.length === cur.length ? c : setFrontmatterList(c, 'related', next, todayISO());
        });
      }
      await refresh();
    },
    [mutate, refresh],
  );

  const startAdd = useCallback((node: MindNode) => {
    setRenamingId(null);
    setAddingFor(node.id);
  }, []);
  const startRename = useCallback((node: MindNode) => {
    setAddingFor(null);
    setRenamingId(node.id);
  }, []);

  const showMenu = useCallback(
    (node: MindNode, e: ReactMouseEvent) => {
      const { issues: allIssues, openFile: open, openContextMenu: openMenu } = L.current;
      const items: ContextMenuItem[] = [
        { label: 'Open', onClick: () => open(node.id) },
        { label: 'Rename', onClick: () => startRename(node) },
        { label: node.kind === 'issue' ? 'Add task' : 'Add subtask', onClick: () => startAdd(node) },
        {
          label: 'Set status →',
          submenu: CANONICAL_STATUSES.map((c) => ({ label: c.label, onClick: () => void setStatus(node, c.id) })),
        },
      ];
      if (node.kind === 'issue') {
        const src = node.record as IssueRecord;
        items.push({ label: 'Link related issue…', onClick: () => setLinkSource(src) });
        const related = allIssues.filter(
          (i) => i.path !== src.path && (src.related.includes(i.path) || i.related.includes(src.path)),
        );
        for (const r of related) items.push({ label: `Unlink → ${r.title}`, onClick: () => void unlinkIssues(src, r) });
      }
      items.push({ separator: true, label: '' });
      items.push({ label: 'Delete', danger: true, onClick: () => void deleteNode(node) });
      openMenu({ x: e.clientX, y: e.clientY, items });
    },
    [startAdd, startRename, setStatus, unlinkIssues, deleteNode],
  );

  const toggleDone = useCallback(
    (node: MindNode, done: boolean) => void setStatus(node, done ? 'done' : 'open'),
    [setStatus],
  );

  const actions: MindMapActions = useMemo(
    () => ({ onAddChild: startAdd, onMenu: showMenu, onToggleDone: toggleDone, onRename: startRename }),
    [startAdd, showMenu, toggleDone, startRename],
  );
  const onNewIssue = useCallback(() => setNewIssueOpen(true), []);

  const onCanvasKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea') || !el.classList.contains('mindmap-card')) return;
      const id = el.dataset.nodeId;
      const node = id ? findNodeById(id) : null;
      if (!node || (node.kind !== 'issue' && node.kind !== 'task')) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        L.current.openFile(node.id);
      } else if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        startAdd(node);
      } else if (e.key === 'F2') {
        e.preventDefault();
        startRename(node);
      } else if (e.key === 'Delete') {
        e.preventDefault();
        void deleteNode(node);
      } else if (e.key === ' ') {
        e.preventDefault();
        toggleDone(node, statusIdOf(node) !== 'done');
      }
    },
    [findNodeById, startAdd, startRename, deleteNode, toggleDone],
  );

  const commitFolder = () => {
    const f = folderDraft.trim().replace(/^\/+|\/+$/g, '');
    if (f !== folder) {
      fitted.current = false;
      setFolder(f);
    }
  };
  const setIssueFolder = (v: string) => {
    setIssueFolderPref(v);
    try {
      localStorage.setItem(ISSUE_FOLDER_KEY, v);
    } catch {
      /* storage unavailable */
    }
  };

  const empty = loaded && issues.length === 0;

  return (
    <div className="mindmap-view" data-testid="mindmap-view">
      <div className="mindmap-toolbar status-row">
        <input
          className="text-input"
          placeholder="Folder (all)"
          title="Folder scope"
          value={folderDraft}
          onChange={(e) => setFolderDraft(e.target.value)}
          onBlur={commitFolder}
          onKeyDown={(e) => e.key === 'Enter' && commitFolder()}
          data-testid="mindmap-folder"
        />
        <input
          className="text-input"
          placeholder="Filter by title…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          data-testid="mindmap-filter"
        />
        <label className="mindmap-toggle" title="Hide done tasks">
          <input type="checkbox" checked={hideDone} onChange={(e) => setHideDone(e.target.checked)} data-action="hide-done" />
          Hide done
        </label>
        <button type="button" className="tool-btn" data-action="refresh" onClick={() => void refresh()} disabled={loading}>
          Refresh
        </button>
        <span className="mindmap-spacer" />
        <div className="mindmap-legend" data-testid="mindmap-legend" aria-label="Status legend">
          {CANONICAL_STATUSES.map((c) => (
            <span key={c.id} className="mindmap-legend-item" data-status={c.id}>
              <span className={`mindmap-dot status-${c.id}`} />
              {c.label}
            </span>
          ))}
        </div>
        <input
          className="text-input mindmap-issue-folder"
          title="Folder for new issues"
          value={issueFolder}
          onChange={(e) => setIssueFolder(e.target.value)}
          data-testid="mindmap-issue-folder"
        />
        {newIssueOpen ? (
          <InlineInput
            testId="mindmap-new-input"
            placeholder="New issue title…"
            onCommit={(t) => {
              setNewIssueOpen(false);
              void createNode(null, t);
            }}
            onCancel={() => setNewIssueOpen(false)}
          />
        ) : (
          <button type="button" className="tool-btn" data-action="new-issue" onClick={onNewIssue}>
            New issue
          </button>
        )}
      </div>

      <div
        className="mindmap-viewport"
        ref={viewportRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div className="mindmap-canvas" ref={canvasRef} onKeyDown={onCanvasKeyDown}>
          <svg className="mindmap-edges" width={layout.bounds.width} height={layout.bounds.height}>
            {layout.edges.map((e) => {
              const mx = (e.x1 + e.x2) / 2;
              return (
                <path
                  key={`${e.from}>${e.to}`}
                  className="mindmap-edge"
                  d={`M ${e.x1} ${e.y1} C ${mx} ${e.y1}, ${mx} ${e.y2}, ${e.x2} ${e.y2}`}
                />
              );
            })}
            {arcs.map((a) => (
              <path
                key={a.key}
                className={`mindmap-related ${hoverId && (a.a === hoverId || a.b === hoverId) ? 'is-active' : ''}`}
                d={a.d}
                data-related={a.key}
              />
            ))}
          </svg>
          {layout.nodes.map((p) => (
            <NodeCard
              key={p.id}
              p={p}
              collapsed={collapsed.has(p.id)}
              selected={selectedId === p.id}
              relatedHover={!!hoverSet && hoverSet.has(p.id)}
              today={today}
              onSelect={setSelectedId}
              onToggleCollapse={onToggleCollapse}
              onOpen={onOpen}
              onHover={setHoverId}
              {...actions}
            />
          ))}
          {addingFor && posById.get(addingFor) && (
            <InlineInput
              testId="mindmap-new-input"
              placeholder={posById.get(addingFor)!.node.kind === 'issue' ? 'New task title…' : 'New subtask title…'}
              style={{
                position: 'absolute',
                left: posById.get(addingFor)!.x,
                top: posById.get(addingFor)!.y + posById.get(addingFor)!.h + 2,
                width: posById.get(addingFor)!.w,
                zIndex: 5,
              }}
              onCommit={(t) => {
                const parent = posById.get(addingFor)!.node;
                setAddingFor(null);
                void createNode(parent, t);
              }}
              onCancel={() => setAddingFor(null)}
            />
          )}
          {renamingId && posById.get(renamingId) && (
            <InlineInput
              testId="mindmap-rename-input"
              initial={posById.get(renamingId)!.node.title}
              style={{
                position: 'absolute',
                left: posById.get(renamingId)!.x,
                top: posById.get(renamingId)!.y,
                width: posById.get(renamingId)!.w,
                height: posById.get(renamingId)!.h,
                zIndex: 5,
              }}
              onCommit={(t) => {
                const node = posById.get(renamingId)!.node;
                setRenamingId(null);
                if (t !== node.title) void renameNode(node, t);
              }}
              onCancel={() => setRenamingId(null)}
            />
          )}
        </div>

        {loading && !loaded && <div className="mindmap-overlay">Loading…</div>}
        {loadError && (
          <div className="mindmap-overlay mindmap-error" role="alert">
            Could not load issues: {loadError}
          </div>
        )}
        {empty && !loadError && (
          <div className="mindmap-overlay mindmap-empty" data-testid="mindmap-empty">
            <h3>No issues yet</h3>
            <p>
              Mark a note as an issue with <code>type: issue</code>. Tasks (<code>type: task</code>) attach to it with{' '}
              <code>issue: "[[Issues/My issue]]"</code>, and nest under another task with{' '}
              <code>parent: "[[Issues/My task]]"</code>. Link issues to each other with{' '}
              <code>related: ["[[Issues/Other issue]]"]</code>.
            </p>
            <button type="button" className="tool-btn mod-cta" data-action="new-issue" onClick={onNewIssue}>
              New issue
            </button>
          </div>
        )}

        {linkSource && (
          <LinkPicker
            candidates={issues.filter((i) => i.path !== linkSource.path)}
            onPick={(t) => void linkIssues(linkSource, t)}
            onClose={() => setLinkSource(null)}
          />
        )}

        <div className="mindmap-zoom">
          <button type="button" className="tool-btn" data-action="zoom-out" title="Zoom out" onClick={() => zoomCentre(1 / 1.2)}>
            −
          </button>
          <button type="button" className="tool-btn" data-action="zoom-in" title="Zoom in" onClick={() => zoomCentre(1.2)}>
            +
          </button>
          <button type="button" className="tool-btn" data-action="fit" title="Fit to view" onClick={fit}>
            Fit
          </button>
        </div>
      </div>
    </div>
  );
}
