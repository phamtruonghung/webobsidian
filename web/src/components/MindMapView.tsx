import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useStore, type ContextMenuItem } from '../lib/store';
import { api, type IssueRecord, type TaskRecord } from '../lib/api';
import { CANONICAL_STATUSES, setTaskStatus, todayISO } from '../lib/tasks';
import { slugify, uniqueNotePath } from '../lib/templates';
import { findNode } from '../lib/tree';
import { themedPopupHost } from '../lib/theme';
import {
  addRelated,
  newNoteContent,
  readFrontmatterList,
  removeRelated,
  setFrontmatterList,
  setFrontmatterTitle,
  wikilinkFor,
  defaultIssueFolder,
} from '../lib/mindmap';
import { buildIssueGraph, filterIssueGraph } from '../lib/issueGraph';
import IssueNetworkCanvas, { type IssueNetworkCanvasHandle } from './IssueNetworkCanvas';

const ISSUE_FOLDER_KEY = 'wo.mindmap.issueFolder';

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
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

interface Overlay {
  id: string;
  x: number; // container coords
  y: number;
}

// ---------------------------------------------------------------- inline input + picker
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
  const [addingFor, setAddingFor] = useState<Overlay | null>(null);
  const [renaming, setRenaming] = useState<Overlay | null>(null);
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
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [issueFolderPref, setIssueFolderPref] = useState<string | null>(readIssueFolder);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<IssueNetworkCanvasHandle | null>(null);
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

  // ----- derived (memoised). The folder scope is already applied server-side to issues.
  const fullGraph = useMemo(() => buildIssueGraph(issues, tasks), [issues, tasks]);
  const graph = useMemo(() => filterIssueGraph(fullGraph, { q, hideDone }), [fullGraph, q, hideDone]);
  const issueDefault = useMemo(() => defaultIssueFolder(issues), [issues]);
  const issueFolder = issueFolderPref ?? issueDefault;

  // ----- write actions (FR-25.5). Handlers read the latest state through a ref so they stay stable.
  const L = useRef({ issues, tasks, issueFolder, notify, openFile, openContextMenu });
  L.current = { issues, tasks, issueFolder, notify, openFile, openContextMenu };

  const recordOf = useCallback((id: string): { kind: 'issue' | 'task'; record: IssueRecord | TaskRecord } | null => {
    const i = L.current.issues.find((x) => x.path === id);
    if (i) return { kind: 'issue', record: i };
    const t = L.current.tasks.find((x) => x.path === id);
    return t ? { kind: 'task', record: t } : null;
  }, []);

  /** Overlay anchor in host-container coords from the canvas node position. */
  const anchorFor = useCallback((id: string): Overlay => {
    const p = canvasRef.current?.nodeClientPos(id);
    const r = hostRef.current?.getBoundingClientRect();
    if (p && r) return { id, x: p.x - r.left, y: p.y - r.top };
    return { id, x: (r?.width ?? 0) / 2, y: (r?.height ?? 0) / 2 };
  }, []);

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

  /** Nearest issue above a task: its own `issue`, else walk the `parent` chain. */
  const ancestorIssue = useCallback((id: string): string | null => {
    const byPath = new Map(L.current.tasks.map((t) => [t.path, t]));
    const seen = new Set<string>();
    let cur = byPath.get(id);
    while (cur && !seen.has(cur.path)) {
      seen.add(cur.path);
      if (cur.issue) return cur.issue;
      cur = cur.parent ? byPath.get(cur.parent) : undefined;
    }
    return null;
  }, []);

  /** Note paths of `id` and every task nested under it (via `parent`, or `issue` when unparented). */
  const subtreePaths = useCallback((id: string): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    const walk = (p: string) => {
      if (seen.has(p)) return;
      seen.add(p);
      out.push(p);
      for (const t of L.current.tasks) if (t.parent === p || (!t.parent && t.issue === p)) walk(t.path);
    };
    walk(id);
    return out;
  }, []);

  const createNode = useCallback(
    async (parentId: string | null, title: string) => {
      const { issueFolder: iFolder, issues: allIssues, tasks: allTasks } = L.current;
      const parentIsIssue = !!parentId && allIssues.some((i) => i.path === parentId);
      const kind = parentId ? 'task' : 'issue';
      try {
        await useStore.getState().loadTree();
        const tree = useStore.getState().tree;
        const known = new Set([...allIssues.map((i) => i.path), ...allTasks.map((t) => t.path)].map((p) => p.toLowerCase()));
        const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
        const dir = parentId ? dirOf(parentId) : iFolder.replace(/^\/+|\/+$/g, '');
        const base = slugify(title) || 'untitled';
        const path = uniqueNotePath(dir, base, (p) => known.has(p.toLowerCase()) || !!findNode(tree, p));
        let issueLink: string | undefined;
        let parentLink: string | undefined;
        if (parentId && parentIsIssue) issueLink = wikilinkFor(parentId);
        else if (parentId) {
          parentLink = wikilinkFor(parentId);
          const ai = ancestorIssue(parentId);
          if (ai) issueLink = wikilinkFor(ai);
        }
        await api.write(path, newNoteContent({ kind, title, issueLink, parentLink, today: todayISO() }));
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
    async (id: string, title: string, status: string) => {
      await mutate(id, title, 'Set status', (c) => setTaskStatus(c, status, todayISO()));
      await refresh();
    },
    [mutate, refresh],
  );

  const renameNode = useCallback(
    async (id: string, oldTitle: string, title: string) => {
      await mutate(id, oldTitle, 'Rename', (c) => setFrontmatterTitle(c, title, todayISO()));
      await refresh();
    },
    [mutate, refresh],
  );

  const deleteNode = useCallback(
    async (id: string, title: string) => {
      const paths = subtreePaths(id);
      const msg =
        paths.length === 1
          ? `Delete "${title}"? It will be moved to the trash.`
          : `Delete "${title}" and its descendants? ${paths.length} notes will be moved to the trash.`;
      if (!window.confirm(msg)) return;
      for (const p of paths) {
        try {
          await api.remove(p);
        } catch (e: unknown) {
          L.current.notify(`Delete "${title}": ${errorMessage(e)}`);
          break;
        }
      }
      await useStore.getState().loadTree();
      await refresh();
    },
    [subtreePaths, refresh],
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

  const startAdd = useCallback(
    (id: string) => {
      setRenaming(null);
      setAddingFor(anchorFor(id));
    },
    [anchorFor],
  );
  const startRename = useCallback(
    (id: string) => {
      setAddingFor(null);
      setRenaming(anchorFor(id));
    },
    [anchorFor],
  );

  const showMenu = useCallback(
    (id: string, x: number, y: number) => {
      const rec = recordOf(id);
      if (!rec) return;
      const { issues: allIssues, openFile: open, openContextMenu: openMenu } = L.current;
      const title = rec.record.title;
      setSelectedId(id);
      const items: ContextMenuItem[] = [
        { label: 'Open', onClick: () => open(id) },
        { label: 'Rename', onClick: () => startRename(id) },
        { label: rec.kind === 'issue' ? 'Add task' : 'Add subtask', onClick: () => startAdd(id) },
        {
          label: 'Set status →',
          submenu: CANONICAL_STATUSES.map((c) => ({ label: c.label, onClick: () => void setStatus(id, title, c.id) })),
        },
      ];
      if (rec.kind === 'issue') {
        const src = rec.record as IssueRecord;
        items.push({ label: 'Link related issue…', onClick: () => setLinkSource(src) });
        const related = allIssues.filter(
          (i) => i.path !== src.path && (src.related.includes(i.path) || i.related.includes(src.path)),
        );
        for (const r of related) items.push({ label: `Unlink → ${r.title}`, onClick: () => void unlinkIssues(src, r) });
      }
      items.push({ separator: true, label: '' });
      items.push({ label: 'Delete', danger: true, onClick: () => void deleteNode(id, title) });
      openMenu({ x, y, items });
    },
    [recordOf, startAdd, startRename, setStatus, unlinkIssues, deleteNode],
  );

  const onNodeClick = useCallback((id: string) => {
    setSelectedId(id);
    L.current.openFile(id);
  }, []);
  const onBackground = useCallback(() => setSelectedId(null), []);
  const onNewIssue = useCallback(() => setNewIssueOpen(true), []);

  const commitFolder = () => {
    const f = folderDraft.trim().replace(/^\/+|\/+$/g, '');
    if (f !== folder) setFolder(f);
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
  const issueCount = graph.nodes.filter((n) => n.kind === 'issue').length;
  const taskCount = graph.nodes.length - issueCount;
  const addingRec = addingFor ? recordOf(addingFor.id) : null;
  const renamingRec = renaming ? recordOf(renaming.id) : null;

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
        <span className="mindmap-stats" data-testid="mindmap-stats">
          {issueCount} issues · {taskCount} tasks · {graph.edges.length} links
        </span>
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

      <div className="mindmap-viewport" ref={hostRef}>
        <IssueNetworkCanvas
          ref={canvasRef}
          graph={graph}
          selectedId={selectedId}
          onNodeClick={onNodeClick}
          onNodeContextMenu={showMenu}
          onBackgroundClick={onBackground}
        />

        {addingFor && addingRec && (
          <InlineInput
            testId="mindmap-new-input"
            placeholder={addingRec.kind === 'issue' ? 'New task title…' : 'New subtask title…'}
            className="mindmap-overlay-input"
            style={{ position: 'absolute', left: addingFor.x, top: addingFor.y + 14, width: 220, zIndex: 5 }}
            onCommit={(t) => {
              const id = addingFor.id;
              setAddingFor(null);
              void createNode(id, t);
            }}
            onCancel={() => setAddingFor(null)}
          />
        )}
        {renaming && renamingRec && (
          <InlineInput
            testId="mindmap-rename-input"
            initial={renamingRec.record.title}
            className="mindmap-overlay-input"
            style={{ position: 'absolute', left: renaming.x, top: renaming.y + 14, width: 220, zIndex: 5 }}
            onCommit={(t) => {
              const { id } = renaming;
              const old = renamingRec.record.title;
              setRenaming(null);
              if (t !== old) void renameNode(id, old, t);
            }}
            onCancel={() => setRenaming(null)}
          />
        )}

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
      </div>
    </div>
  );
}
