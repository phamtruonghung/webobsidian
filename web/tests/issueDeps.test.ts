import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIssueGraph, filterIssueGraph, labelPriority, topBlockers, type IssueInput, type TaskInput } from '../src/lib/issueGraph';
import { addBlocker, removeBlocker, wikiTargets, linkMatchesPath } from '../src/lib/blockedBy';
import { readFrontmatterList } from '../src/lib/mindmap';

const iss = (path: string, o: Partial<IssueInput> = {}): IssueInput => ({ path, title: path, statusRaw: 'open', related: [], ...o });
const tsk = (path: string, o: Partial<TaskInput> = {}): TaskInput => ({ path, title: path, statusRaw: 'open', issue: null, parent: null, ...o });
const score = (g: ReturnType<typeof buildIssueGraph>, id: string) => g.nodes.find((n) => n.id === id)!;

test('dep edges: blocker->blocked, non-node ignored, self dropped, deduped, deg unaffected', () => {
  const g = buildIssueGraph([iss('A'), iss('B', { blockedBy: ['A', 'A', 'people/Bob', 'B'] })], []);
  assert.deepEqual(g.deps, [{ source: 'A', target: 'B', kind: 'depends' }]);
  assert.equal(score(g, 'A').deg, 0);
  assert.equal(g.edges.length, 0);
});

test('transitive score; done blocker stops propagation; done downstream not counted', () => {
  const g = buildIssueGraph(
    [iss('A'), iss('B', { blockedBy: ['A'] }), iss('C', { blockedBy: ['B'] }), iss('D', { blockedBy: ['C'], statusRaw: 'done' })],
    [tsk('E', { blockedBy: ['C'] })],
  );
  assert.equal(score(g, 'A').blockScore, 3); // B, C, E (D done)
  assert.equal(score(g, 'C').blockScore, 1);
  const g2 = buildIssueGraph(
    [iss('A'), iss('B', { blockedBy: ['A'], statusRaw: 'done' }), iss('C', { blockedBy: ['B'] })],
    [],
  );
  assert.equal(score(g2, 'A').blockScore, 0);
  assert.equal(score(g2, 'B').blockScore, 0);
});

test('cycles are safe and flagged', () => {
  const g = buildIssueGraph([iss('A', { blockedBy: ['B'] }), iss('B', { blockedBy: ['A'] }), iss('C', { blockedBy: ['A'] })], []);
  assert.equal(score(g, 'A').depCycle, true);
  assert.equal(score(g, 'B').depCycle, true);
  assert.equal(score(g, 'C').depCycle, false);
  assert.equal(score(g, 'A').blockScore, 2);
});

test('topBlockers order', () => {
  const g = buildIssueGraph(
    [
      iss('a', { title: 'zeta' }),
      iss('b', { title: 'beta', statusRaw: 'in-progress' }),
      iss('c', { title: 'alpha', statusRaw: 'done' }),
      iss('x', { blockedBy: ['a', 'b'] }),
      iss('y', { blockedBy: ['c'] }),
      iss('z', { blockedBy: ['c'] }),
    ],
    [],
  );
  assert.deepEqual(topBlockers(g, 10).map((n) => n.id), ['b', 'a']); // c done => 0 score
  assert.deepEqual(topBlockers(g, 1).map((n) => n.id), ['b']);
});

test('filter keeps full-graph scores and deps; depsOnly', () => {
  const g = buildIssueGraph([iss('A'), iss('B', { blockedBy: ['A'] }), iss('C', { blockedBy: ['B'] }), iss('lone')], []);
  const f = filterIssueGraph(g, { q: 'A' });
  assert.equal(score(f, 'A').blockScore, 2);
  const d = filterIssueGraph(g, { depsOnly: true });
  assert.deepEqual(d.nodes.map((n) => n.id).sort(), ['A', 'B', 'C']);
  assert.equal(d.deps.length, 2);
  const h = filterIssueGraph(g, { folder: 'zzz', depsOnly: true });
  assert.equal(h.nodes.length, 0);
});

test('labelPriority boosts blockers', () => {
  const g = buildIssueGraph([iss('A'), iss('B'), iss('C', { blockedBy: ['B'] })], [tsk('T', { blockedBy: ['B'] })]);
  assert.equal(labelPriority(g)[0], 'B');
});

const note = (fm: string) => `---\n${fm}\n---\nbody\n`;
const T = '2026-01-01';

test('wikiTargets / linkMatchesPath', () => {
  assert.deepEqual(wikiTargets('see [[a/B|x]] and [[C#h]]'), ['a/B', 'C']);
  assert.equal(linkMatchesPath('B', 'a/B.md'), true);
  assert.equal(linkMatchesPath('a/b', 'a/B.md'), true);
  assert.equal(linkMatchesPath('a/C', 'a/B.md'), false);
});

test('addBlocker appends, keeps scalar prose verbatim, no dup', () => {
  const a = addBlocker(note('title: t\nblocked_by:\n  - "[[x/One]]"'), 'x/Two.md', T);
  assert.deepEqual(readFrontmatterList(a, 'blocked_by'), ['[[x/One]]', '[[x/Two]]']);
  assert.equal(addBlocker(a, 'x/Two.md', T), a);
  const b = addBlocker(note('title: t\nblocked_by: waiting on Bob'), 'x/Two.md', T);
  assert.deepEqual(readFrontmatterList(b, 'blocked_by'), ['waiting on Bob', '[[x/Two]]']);
});

test('removeBlocker removes only matching items, both keys', () => {
  const c = note('title: t\nblocked_by:\n  - "[[x/One]]"\n  - "[[x/Two]]"\n  - "Bob"\ndepends_on:\n  - "[[x/Two]]"');
  const r = removeBlocker(c, 'x/Two.md', T);
  assert.deepEqual(readFrontmatterList(r, 'blocked_by'), ['[[x/One]]', 'Bob']);
  assert.deepEqual(readFrontmatterList(r, 'depends_on'), []);
  assert.equal(removeBlocker(r, 'x/Nope.md', T), r);
});

test('addBlocker: unquoted [[a]] nested-array quirk keeps the link', async () => {
  const { addBlocker } = await import('../src/lib/blockedBy');
  const out = addBlocker('---\ntype: task\nblocked_by: [[a]]\n---\nbody\n', 'x/b.md', '2026-12-17');
  assert.match(out, /- "\[\[a\]\]"\n  - "\[\[x\/b\]\]"/);
});

test('removeBlocker keeps person links and prose in a mixed scalar', () => {
  const c = note('title: t\nblocked_by: "[[phuong]] — the quotation; also needs [[Tasks/b]]"');
  const r = removeBlocker(c, 'Tasks/b.md', T);
  const items = readFrontmatterList(r, 'blocked_by');
  assert.equal(items.length, 1);
  assert.ok(items[0].includes('[[phuong]] — the quotation'));
  assert.ok(!items[0].includes('Tasks/b'));
});

test('removeBlocker removes only the matching link inside a multi-link item', () => {
  const c = note('title: t\nblocked_by:\n  - "[[Tasks/a]] and [[Tasks/b]]"');
  const items = readFrontmatterList(removeBlocker(c, 'Tasks/b.md', T), 'blocked_by');
  assert.equal(items.length, 1);
  assert.ok(items[0].includes('[[Tasks/a]]'));
  assert.ok(!items[0].includes('Tasks/b'));
});

test('removeBlocker leaves person items, drops link-only items', () => {
  const c = note('title: t\nblocked_by:\n  - "[[phuong]]"\n  - "[[Tasks/b]]"');
  assert.deepEqual(readFrontmatterList(removeBlocker(c, 'Tasks/b.md', T), 'blocked_by'), ['[[phuong]]']);
  const only = note('title: t\nblocked_by:\n  - "[[Tasks/b]]"');
  assert.deepEqual(readFrontmatterList(removeBlocker(only, 'Tasks/b.md', T), 'blocked_by'), []);
});
