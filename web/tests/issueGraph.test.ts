import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildIssueGraph,
  filterIssueGraph,
  graphStatus,
  labelOrder,
  labelPriority,
  type IssueInput,
  type TaskInput,
} from '../src/lib/issueGraph';

const iss = (path: string, o: Partial<IssueInput> = {}): IssueInput => ({
  path, title: path, statusRaw: 'open', related: [], ...o,
});
const tsk = (path: string, o: Partial<TaskInput> = {}): TaskInput => ({
  path, title: path, statusRaw: 'open', issue: null, parent: null, ...o,
});
const kinds = (g: ReturnType<typeof buildIssueGraph>) =>
  Object.fromEntries(g.edges.map((e) => [`${e.source}|${e.target}`, e.kind]));

test('nodes: every issue and task, with status ids', () => {
  const g = buildIssueGraph(
    [iss('I/a.md', { statusRaw: 'blocked' }), iss('I/b.md', { statusRaw: 'weird' })],
    [tsk('T/x.md', { statusRaw: 'done' }), tsk('T/y.md', { statusRaw: null })],
  );
  assert.equal(g.nodes.length, 4);
  const s = Object.fromEntries(g.nodes.map((n) => [n.id, n.statusId]));
  assert.deepEqual(s, { 'I/a.md': 'blocked', 'I/b.md': 'unknown', 'T/x.md': 'done', 'T/y.md': 'open' });
  assert.equal(graphStatus('in-progress'), 'in-progress');
});

test('edges: kinds, dedupe, priority, dangling and self ignored', () => {
  const g = buildIssueGraph(
    [iss('I/a.md', { related: ['I/b.md', 'I/a.md', 'gone.md', 'T/x.md'], links: ['I/b.md'] }), iss('I/b.md', { related: ['I/a.md'] })],
    [
      tsk('T/x.md', { issue: 'I/a.md', parent: 'T/y.md', links: ['I/a.md', 'T/x.md', 'nope.md'] }),
      tsk('T/y.md', { issue: 'I/a.md', parent: 'I/a.md' }),
      tsk('T/z.md', { issue: 'missing.md', links: ['T/y.md'] }),
    ],
  );
  const k = kinds(g);
  assert.equal(k['I/a.md|T/x.md'], 'task-issue'); // beats related + link
  assert.equal(k['I/a.md|T/y.md'], 'task-issue'); // beats task-parent
  assert.equal(k['T/x.md|T/y.md'], 'task-parent');
  assert.equal(k['I/a.md|I/b.md'], 'related');
  assert.equal(k['T/y.md|T/z.md'], 'link');
  assert.equal(g.edges.length, 5);
});

test('filter: folder keeps tasks, drops issues outside', () => {
  const g = buildIssueGraph([iss('A/i.md'), iss('B/j.md')], [tsk('T/x.md', { issue: 'A/i.md' }), tsk('T/y.md', { issue: 'B/j.md' })]);
  const f = filterIssueGraph(g, { folder: 'A' });
  assert.deepEqual(f.nodes.map((n) => n.id).sort(), ['A/i.md', 'T/x.md', 'T/y.md']);
  assert.equal(f.edges.length, 1);
  assert.equal(f.nodes.find((n) => n.id === 'T/y.md')!.deg, 0);
  assert.equal(filterIssueGraph(g, { folder: 'AB' }).nodes.length, 2);
});

test('filter: q keeps matches + 1-hop; hideDone drops done tasks only', () => {
  const g = buildIssueGraph(
    [iss('I/a.md', { title: 'Alpha', statusRaw: 'done' }), iss('I/b.md', { title: 'Beta' })],
    [
      tsk('T/x.md', { title: 'Fix ALPHA bug', issue: 'I/a.md' }),
      tsk('T/y.md', { title: 'other', issue: 'I/b.md', parent: 'T/x.md' }),
      tsk('T/z.md', { title: 'zzz', issue: 'I/b.md', statusRaw: 'done' }),
    ],
  );
  const q = filterIssueGraph(g, { q: 'alpha' });
  assert.deepEqual(q.nodes.map((n) => n.id).sort(), ['I/a.md', 'T/x.md', 'T/y.md']);
  assert.equal(q.nodes.find((n) => n.id === 'T/x.md')!.deg, 2);
  assert.equal(q.nodes.find((n) => n.id === 'T/y.md')!.deg, 1);
  const h = filterIssueGraph(g, { hideDone: true });
  assert.ok(!h.nodes.some((n) => n.id === 'T/z.md'));
  assert.ok(h.nodes.some((n) => n.id === 'I/a.md')); // done issue stays
  assert.equal(h.nodes.find((n) => n.id === 'I/b.md')!.deg, 1);
  // q neighbours computed after hideDone
  const both = filterIssueGraph(g, { hideDone: true, q: 'beta' });
  assert.deepEqual(both.nodes.map((n) => n.id).sort(), ['I/b.md', 'T/y.md']);
});

test('label priority and forced front', () => {
  const g = buildIssueGraph([iss('I/a.md'), iss('I/b.md')], [
    tsk('T/1.md', { issue: 'I/b.md' }), tsk('T/2.md', { issue: 'I/b.md', parent: 'T/1.md' }), tsk('T/3.md'),
  ]);
  assert.deepEqual(labelPriority(g), ['I/b.md', 'I/a.md', 'T/1.md', 'T/2.md', 'T/3.md']);
  assert.deepEqual(labelOrder(g, { hovered: 'T/3.md', selected: 'I/a.md' }).slice(0, 3), ['T/3.md', 'I/a.md', 'I/b.md']);
  assert.deepEqual(labelOrder(g, { hovered: 'nope', selected: null }), labelPriority(g));
});

test('live-vault shaped fixture: 15 issues, 111 tasks', () => {
  const issues = Array.from({ length: 15 }, (_, i) => iss(`Issues/i${i}.md`));
  const tasks = Array.from({ length: 111 }, (_, i) => tsk(`Tasks/t${i}.md`, { issue: `Issues/i${i % 15}.md` }));
  tasks[0].links = ['Tasks/t1.md', 'Tasks/t0.md', 'ghost.md']; // 1 new, self + dangling dropped
  tasks[2].links = ['Issues/i2.md']; // dup of task-issue pair? t2 -> i2 yes
  tasks[3].links = ['Issues/i9.md']; // new pair
  const g = buildIssueGraph(issues, tasks);
  assert.equal(g.nodes.length, 126);
  assert.equal(g.edges.length, 111 + 2);
  assert.equal(g.edges.filter((e) => e.kind === 'link').length, 2);
  assert.equal(g.nodes.reduce((s, n) => s + n.deg, 0), 2 * g.edges.length);
});
