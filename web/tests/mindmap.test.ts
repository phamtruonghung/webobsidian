import assert from 'node:assert/strict';
import { test } from 'node:test';
import matter from 'gray-matter';
import type { IssueRecord, TaskRecord } from '../src/lib/api';
import {
  addRelated,
  buildForest,
  cardStatus,
  defaultIssueFolder,
  descendantPaths,
  filterForest,
  ISSUES_ID,
  TASKS_ID,
  layoutForest,
  newNoteContent,
  readFrontmatterList,
  relatedEdges,
  removeRelated,
  setFrontmatterList,
  setFrontmatterTitle,
  wikilinkFor,
  type MindNode,
} from '../src/lib/mindmap';
import { setTaskStatus } from '../src/lib/tasks';

function issue(path: string, o: Partial<IssueRecord> = {}): IssueRecord {
  return {
    path,
    title: path.replace(/^.*\//, '').replace(/\.md$/, ''),
    status: 'open',
    statusRaw: 'open',
    related: [],
    relatedRaw: [],
    tags: [],
    created: null,
    updated: null,
    ...o,
  };
}
function task(path: string, o: Partial<TaskRecord> = {}): TaskRecord {
  return {
    path,
    title: path.replace(/^.*\//, '').replace(/\.md$/, ''),
    status: 'open',
    statusRaw: 'open',
    priority: null,
    owner: null,
    due: null,
    raised: null,
    created: null,
    updated: null,
    tags: [],
    issue: null,
    parent: null,
    issueRaw: null,
    parentRaw: null,
    ...o,
  };
}
const under = (issuePath: string, o: Partial<TaskRecord> = {}) =>
  ({ issue: issuePath, issueRaw: `[[${issuePath}]]`, ...o }) as Partial<TaskRecord>;
const child = (parentPath: string, o: Partial<TaskRecord> = {}) =>
  ({ parent: parentPath, parentRaw: `[[${parentPath}]]`, ...o }) as Partial<TaskRecord>;
const find = (n: MindNode, id: string): MindNode | undefined =>
  n.id === id ? n : n.children.map((c) => find(c, id)).find(Boolean);

test('buildForest: issue -> task -> subtask with progress', () => {
  const issues = [issue('Issues/a.md')];
  const tasks = [
    task('T/t1.md', under('Issues/a.md', { status: 'done', statusRaw: 'done' })),
    task('T/t2.md', under('Issues/a.md')),
    task('T/s1.md', child('T/t2.md', { ...under('Issues/a.md'), status: 'done', statusRaw: 'done' })),
    task('T/s2.md', child('T/t2.md')),
  ];
  const f = buildForest(issues, tasks);
  assert.equal(f.kind, 'root');
  assert.deepEqual(f.children.map((c) => c.id), [ISSUES_ID, TASKS_ID]);
  assert.deepEqual(f.children.map((c) => c.kind), ['issues', 'tasks']);
  assert.deepEqual(f.children[0].children.map((c) => c.id), ['Issues/a.md']);
  assert.equal(f.children[1].children.length, 0);
  const a = f.children[0].children[0];
  assert.deepEqual(a.children.map((c) => c.id), ['T/t1.md', 'T/t2.md']);
  assert.deepEqual(find(f, 'T/t2.md')!.children.map((c) => c.id), ['T/s1.md', 'T/s2.md']);
  assert.deepEqual(a.progress, { done: 2, total: 4 });
  assert.deepEqual(find(f, 'T/t2.md')!.progress, { done: 1, total: 2 });
  assert.deepEqual(f.progress, { done: 2, total: 4 });
});

test('buildForest: parent wins over issue (even a different one)', () => {
  const issues = [issue('Issues/a.md'), issue('Issues/b.md')];
  const tasks = [
    task('T/p.md', under('Issues/a.md')),
    task('T/c.md', { ...child('T/p.md'), ...under('Issues/b.md') }),
  ];
  const f = buildForest(issues, tasks);
  assert.deepEqual(find(f, 'T/p.md')!.children.map((c) => c.id), ['T/c.md']);
  assert.equal(find(f, 'Issues/b.md')!.children.length, 0);
});

test('buildForest: every task is mapped; unresolved and free tasks land in the Tasks corner', () => {
  const issues = [issue('Issues/a.md')];
  const tasks = [
    task('T/broken.md', { issueRaw: '[[Nope]]' }),
    task('T/brokenparent.md', { parentRaw: '[[Nope]]' }),
    task('T/free.md'), // declares neither issue nor parent
    task('T/orphanchild.md', child('T/free.md')), // resolves to a task -> child of free
    task('T/linked.md', under('Issues/a.md')),
  ];
  const f = buildForest(issues, tasks);
  const tc = f.children.find((c) => c.kind === 'tasks')!;
  assert.deepEqual(tc.children.map((c) => c.id), ['T/broken.md', 'T/brokenparent.md', 'T/free.md']);
  assert.deepEqual(find(f, 'T/free.md')!.children.map((c) => c.id), ['T/orphanchild.md']);
  assert.deepEqual(find(f, 'Issues/a.md')!.children.map((c) => c.id), ['T/linked.md']);
  for (const t of tasks) assert.ok(find(f, t.path), t.path);
  assert.deepEqual(tc.progress, { done: 0, total: 4 });
});

test('buildForest: both corners exist even when empty', () => {
  const f = buildForest([], []);
  assert.deepEqual(f.children.map((c) => c.kind), ['issues', 'tasks']);
  assert.ok(f.children.every((c) => c.children.length === 0));
});

test('buildForest: parent cycle is cut at the closing edge and flagged', () => {
  const issues = [issue('Issues/a.md')];
  const tasks = [
    task('T/a.md', { ...child('T/b.md'), ...under('Issues/a.md') }),
    task('T/b.md', { ...child('T/a.md'), ...under('Issues/a.md') }),
    task('T/self.md', child('T/self.md')),
  ];
  const f = buildForest(issues, tasks);
  const count = (n: MindNode): number => 1 + n.children.reduce((s, c) => s + count(c), 0);
  assert.equal(count(f), 1 + 2 + 1 + 3); // root + 2 corners + issue + 3 tasks
  const flagged = [...['T/a.md', 'T/b.md', 'T/self.md']].filter((id) => find(f, id)!.cycle);
  assert.deepEqual(flagged, ['T/b.md', 'T/self.md']);
  assert.deepEqual(find(f, 'Issues/a.md')!.children.map((c) => c.id), ['T/b.md']);
  assert.deepEqual(find(f, 'T/b.md')!.children.map((c) => c.id), ['T/a.md']);
});

test('buildForest: children ordered by title then path', () => {
  const issues = [issue('I/z.md', { title: 'Alpha' }), issue('I/y.md', { title: 'Alpha' }), issue('I/x.md', { title: 'Beta' })];
  const f = buildForest(issues, []);
  assert.deepEqual(f.children[0].children.map((c) => c.id), ['I/y.md', 'I/z.md', 'I/x.md']);
});

test('relatedEdges: undirected, deduped, no self, both ends must exist', () => {
  const issues = [
    issue('I/a.md', { related: ['I/b.md', 'I/a.md', 'I/ghost.md', 'T/task.md'] }),
    issue('I/b.md', { related: ['I/a.md'] }),
    issue('I/c.md', { related: ['I/a.md'] }),
  ];
  assert.deepEqual(relatedEdges(issues), [
    { a: 'I/a.md', b: 'I/b.md' },
    { a: 'I/a.md', b: 'I/c.md' },
  ]);
});

const OPTS = { colWidth: 100, colGap: 20, nodeHeight: 30, rowGap: 10 };

function sample() {
  const issues = [issue('I/a.md'), issue('I/b.md')];
  const tasks = [
    task('T/t1.md', under('I/a.md')),
    task('T/t2.md', under('I/a.md')),
    task('T/s1.md', child('T/t2.md')),
    task('T/s2.md', child('T/t2.md')),
    task('T/s3.md', child('T/t2.md')),
    task('T/u1.md', under('I/b.md')),
  ];
  return buildForest(issues, tasks);
}

test('layoutForest: columns by depth, one row per leaf, parent centred, no overlap', () => {
  const l = layoutForest(sample(), new Set(), OPTS);
  const by = new Map(l.nodes.map((n) => [n.id, n]));
  assert.equal(by.get('__root__'), undefined); // hidden container is not laid out
  assert.equal(by.get(ISSUES_ID)!.x, 0);
  assert.equal(by.get(TASKS_ID)!.x, 0);
  assert.equal(by.get('I/a.md')!.x, 120);
  assert.equal(by.get('T/s1.md')!.x, 360);
  const leaves = ['T/t1.md', 'T/s1.md', 'T/s2.md', 'T/s3.md', 'T/u1.md'];
  assert.deepEqual(leaves.map((id) => by.get(id)!.y), [0, 40, 80, 120, 160]);
  assert.equal(by.get('T/t2.md')!.y, 80); // centre of s1..s3
  assert.equal(by.get('I/a.md')!.y, (0 + 80) / 2);
  const kids = ['I/a.md', 'I/b.md'].map((id) => by.get(id)!.y);
  assert.equal(by.get(ISSUES_ID)!.y, (kids[0] + kids[1]) / 2);
  assert.equal(by.get(TASKS_ID)!.y, 200); // empty corner is its own row
  for (let i = 0; i < l.nodes.length; i++) {
    for (let j = i + 1; j < l.nodes.length; j++) {
      const a = l.nodes[i];
      const b = l.nodes[j];
      const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      assert.equal(overlap, false, `${a.id} overlaps ${b.id}`);
    }
  }
  assert.equal(l.edges.length, l.nodes.length - 2); // no edges from the hidden root
  assert.ok(!l.edges.some((e) => e.from === '__root__'));
  assert.deepEqual(l.bounds, { x: 0, y: 0, width: 3 * 120 + 100, height: 230 });
});

test('layoutForest: collapsed node hides descendants and becomes a leaf row', () => {
  const l = layoutForest(sample(), new Set(['T/t2.md']), OPTS);
  const ids = l.nodes.map((n) => n.id);
  assert.ok(!ids.includes('T/s1.md'));
  assert.ok(ids.includes('T/t2.md'));
  const by = new Map(l.nodes.map((n) => [n.id, n]));
  assert.deepEqual(['T/t1.md', 'T/t2.md', 'T/u1.md'].map((id) => by.get(id)!.y), [0, 40, 80]);
  assert.equal(l.edges.some((e) => e.from === 'T/t2.md'), false);
});

test('filterForest: title match keeps ancestors and descendants of a match; progress unchanged', () => {
  const f = sample();
  const g = filterForest(f, { q: 'T2' });
  assert.deepEqual(g.children.map((c) => c.id), [ISSUES_ID, TASKS_ID]); // both corners always kept
  const ga = g.children[0].children[0];
  assert.equal(ga.id, 'I/a.md');
  assert.deepEqual(ga.children.map((c) => c.id), ['T/t2.md']);
  assert.equal(ga.children[0].children.length, 3);
  assert.deepEqual(ga.progress, f.children[0].children[0].progress);
  const h = filterForest(f, { q: 's2' });
  assert.deepEqual(find(h, 'T/t2.md')!.children.map((c) => c.id), ['T/s2.md']);
  assert.equal(find(h, 'T/t1.md'), undefined);
  const none = filterForest(f, { q: 'zzz' });
  assert.deepEqual(none.children.map((c) => c.id), [ISSUES_ID, TASKS_ID]);
  assert.ok(none.children.every((c) => c.children.length === 0));
  assert.equal(filterForest(f, { q: '  ' }), f);
});

test('filterForest: hideDone drops done tasks with subtree, keeps issues and progress', () => {
  const issues = [issue('I/a.md'), issue('I/b.md')];
  const tasks = [
    task('T/d.md', under('I/a.md', { status: 'done', statusRaw: 'done' })),
    task('T/dc.md', child('T/d.md')),
    task('T/o.md', under('I/a.md')),
  ];
  const f = buildForest(issues, tasks);
  const g = filterForest(f, { hideDone: true });
  assert.deepEqual(g.children.map((c) => c.id), [ISSUES_ID, TASKS_ID]);
  assert.deepEqual(g.children[0].children.map((c) => c.id), ['I/a.md', 'I/b.md']);
  const ga = g.children[0].children[0];
  assert.deepEqual(ga.children.map((c) => c.id), ['T/o.md']);
  assert.deepEqual(ga.progress, { done: 1, total: 3 });
});

const NOTE = '---\ntype: issue\ntitle: A\nrelated: ["[[x]]"]\nstatus: open\ntags:\n  - t\n---\n\nbody\n';

test('setFrontmatterList: replace existing key in place, bump updated', () => {
  const out = setFrontmatterList(NOTE, 'related', ['[[Issues/b]]', '[[Issues/c]]'], '2026-01-02');
  assert.equal(
    out,
    '---\ntype: issue\ntitle: A\nrelated:\n  - "[[Issues/b]]"\n  - "[[Issues/c]]"\nstatus: open\ntags:\n  - t\nupdated: 2026-01-02\n---\n\nbody\n',
  );
});

test('setFrontmatterList: adds a missing key at the end; replaces a multi-line block', () => {
  const added = setFrontmatterList('---\ntype: issue\n---\nbody', 'related', ['[[a]]'], '2026-01-02');
  assert.equal(added, '---\ntype: issue\nrelated:\n  - "[[a]]"\nupdated: 2026-01-02\n---\nbody');
  const src = '---\nrelated:\n  - "[[a]]"\n  - "[[b]]"\nstatus: open\n---\n';
  const out = setFrontmatterList(src, 'related', ['[[c]]'], '2026-01-02');
  assert.equal(out, '---\nrelated:\n  - "[[c]]"\nstatus: open\nupdated: 2026-01-02\n---\n');
});

test('unindented related block list: read round-trips and write replaces it without duplication', () => {
  const src =
    '---\ntype: issue\ntitle: A\nrelated:\n- "[[Issues/b]]"\n- "[[Issues/c]]"\nstatus: open\n---\n\nbody\n';
  assert.deepEqual(readFrontmatterList(src, 'related'), ['[[Issues/b]]', '[[Issues/c]]']);
  const out = setFrontmatterList(src, 'related', ['[[Issues/b]]', '[[Issues/c]]', '[[Issues/d]]'], '2026-01-02');
  assert.equal(
    out,
    '---\ntype: issue\ntitle: A\nrelated:\n  - "[[Issues/b]]"\n  - "[[Issues/c]]"\n  - "[[Issues/d]]"\nstatus: open\nupdated: 2026-01-02\n---\n\nbody\n',
  );
  const fm = matter(out).data;
  assert.deepEqual(fm.related, ['[[Issues/b]]', '[[Issues/c]]', '[[Issues/d]]']);
  assert.equal(fm.status, 'open');
  // Unindented list followed by another key, unlinking one entry keeps the rest.
  const out2 = setFrontmatterList(src, 'related', ['[[Issues/c]]'], '2026-01-02');
  assert.deepEqual(matter(out2).data.related, ['[[Issues/c]]']);
});

test('setFrontmatterList: empty list removes the key entirely', () => {
  const src = '---\ntype: issue\nrelated:\n  - "[[a]]"\nstatus: open\n---\nbody';
  const out = setFrontmatterList(src, 'related', [], '2026-01-02');
  assert.equal(out, '---\ntype: issue\nstatus: open\nupdated: 2026-01-02\n---\nbody');
  assert.equal(setFrontmatterList('---\ntype: issue\n---\nbody', 'related', [], '2026-01-02'), '---\ntype: issue\n---\nbody');
});

test('setFrontmatterList: keeps CRLF, BOM, body; output parses back', () => {
  const src = '﻿---\r\ntype: issue\r\nstatus: open\r\n---\r\n\r\nbody\r\nmore\r\n';
  const out = setFrontmatterList(src, 'related', ['[[Issues/b]]'], '2026-01-02');
  assert.ok(out.startsWith('﻿---\r\n'));
  assert.ok(!/[^\r]\n/.test(out));
  assert.ok(out.endsWith('---\r\n\r\nbody\r\nmore\r\n'));
  const fm = matter(out.slice(1)).data;
  assert.deepEqual(fm.related, ['[[Issues/b]]']);
  assert.equal(fm.status, 'open');
  assert.equal(fm.type, 'issue');
});

test('setFrontmatterList: same guarantees as setTaskStatus (no-frontmatter note gets one)', () => {
  const out = setFrontmatterList('hello\n', 'related', ['[[a]]'], '2026-01-02');
  assert.equal(out, '---\nrelated:\n  - "[[a]]"\nupdated: 2026-01-02\n---\nhello\n');
  assert.equal(setTaskStatus('---\ntype: task\n---\n', 'done', '2026-01-02'), '---\ntype: task\nstatus: done\nupdated: 2026-01-02\n---\n');
});

test('setFrontmatterTitle: only title and updated change', () => {
  const out = setFrontmatterTitle(NOTE, 'New: "title"', '2026-01-02');
  assert.equal(
    out,
    '---\ntype: issue\ntitle: "New: \\"title\\""\nrelated: ["[[x]]"]\nstatus: open\ntags:\n  - t\nupdated: 2026-01-02\n---\n\nbody\n',
  );
  assert.equal(matter(out).data.title, 'New: "title"');
});

test('wikilinkFor / addRelated / removeRelated', () => {
  assert.equal(wikilinkFor('Issues/foo.md'), '[[Issues/foo]]');
  assert.deepEqual(addRelated(['[[a]]'], 'Issues/foo.md'), ['[[a]]', '[[Issues/foo]]']);
  assert.deepEqual(addRelated(['[[foo|Alias]]'], 'Issues/foo.md'), ['[[foo|Alias]]']);
  const raws = ['[[foo]]', '[[Issues/foo]]', '[[Issues/foo.md]]', '[[foo|Alias]]', '[[foo#Heading]]', '[[Issues/foo#h|x]]', '[[bar]]', '[[Other/foobar]]'];
  assert.deepEqual(removeRelated(raws, 'Issues/foo.md'), ['[[bar]]', '[[Other/foobar]]']);
});

test('newNoteContent: issue and task, YAML round-trips awkward titles', () => {
  const issueNote = newNoteContent({ kind: 'issue', title: 'Mất điện', today: '2026-01-02' });
  assert.equal(issueNote, '---\ntype: issue\ntitle: "Mất điện"\nstatus: open\ncreated: 2026-01-02\nupdated: 2026-01-02\n---\n\n# Mất điện\n');
  const nasty = 'Fix: "login" #1 - it\'s [broken]';
  const t = newNoteContent({
    kind: 'task',
    title: nasty,
    issueLink: '[[Issues/foo]]',
    parentLink: '[[Tasks/p]]',
    today: '2026-01-02',
  });
  const d = matter(t).data;
  assert.equal(d.title, nasty);
  assert.equal(d.type, 'task');
  assert.equal(d.status, 'open');
  assert.equal(d.issue, '[[Issues/foo]]');
  assert.equal(d.parent, '[[Tasks/p]]');
  assert.ok(t.endsWith(`\n# ${nasty}\n`));
  assert.equal(matter(newNoteContent({ kind: 'task', title: 'yes', today: '2026-01-02' })).data.title, 'yes');
  assert.equal(matter(newNoteContent({ kind: 'task', title: 'a\nb', today: '2026-01-02' })).data.title, 'a b');
});

test('defaultIssueFolder / descendantPaths', () => {
  assert.equal(defaultIssueFolder([]), 'Issues');
  assert.equal(defaultIssueFolder([issue('A/x.md'), issue('B/y.md'), issue('B/z.md')]), 'B');
  assert.equal(defaultIssueFolder([issue('B/y.md'), issue('A/x.md')]), 'A');
  const f = sample();
  assert.deepEqual(descendantPaths(find(f, 'T/t2.md')!), ['T/t2.md', 'T/s1.md', 'T/s2.md', 'T/s3.md']);
  assert.deepEqual(descendantPaths(find(f, 'I/b.md')!), ['I/b.md', 'T/u1.md']);
});

test('readFrontmatterList: block list, inline list, scalar, missing key, CRLF', () => {
  const block = '---\ntitle: A\nrelated:\n  - "[[Issues/B]]"\n  - [[Issues/C]]\nstatus: open\n---\nbody\nrelated:\n  - nope\n';
  assert.deepEqual(readFrontmatterList(block, 'related'), ['[[Issues/B]]', '[[Issues/C]]']);
  const inline = '---\nrelated: ["[[Issues/B]]", \'[[Issues/C, D]]\']\n---\n';
  assert.deepEqual(readFrontmatterList(inline, 'related'), ['[[Issues/B]]', '[[Issues/C, D]]']);
  const scalar = '---\nrelated: "[[Issues/B]]"\n---\n';
  assert.deepEqual(readFrontmatterList(scalar, 'related'), ['[[Issues/B]]']);
  assert.deepEqual(readFrontmatterList('---\ntitle: A\n---\nrelated: x\n', 'related'), []);
  assert.deepEqual(readFrontmatterList('no frontmatter', 'related'), []);
  assert.deepEqual(readFrontmatterList(block.replace(/\n/g, '\r\n'), 'related'), ['[[Issues/B]]', '[[Issues/C]]']);
});

test('cardStatus: waiting task -> blocked, done -> done, issue status, unknown, corner none', () => {
  const f = buildForest(
    [issue('I/a.md', { statusRaw: 'doing' }), issue('I/b.md', { statusRaw: 'weird' })],
    [
      task('T/w.md', { statusRaw: 'waiting', status: 'waiting' }),
      task('T/d.md', { statusRaw: 'done', status: 'done' }),
    ],
  );
  const get = (id: string) => find(f, id)!;
  assert.equal(cardStatus(get('T/w.md')), 'blocked');
  assert.equal(cardStatus(get('T/d.md')), 'done');
  assert.equal(cardStatus(get('I/a.md')), 'in-progress');
  assert.equal(cardStatus(get('I/b.md')), 'unknown');
  assert.equal(cardStatus(get(ISSUES_ID)), null);
});
