import { describe, it, expect } from 'vitest';
import { parseNote } from './markdown.js';
import { normaliseStatus, taskRecordFrom, filterTasks, type TaskRecord } from './tasks.js';

/** Build a ParsedNote the same way the real pipeline does (through gray-matter),
 *  so Date-typed frontmatter values (unquoted YAML dates) are exercised for real. */
function note(rel: string, raw: string) {
  return parseNote(rel, raw);
}

describe('normaliseStatus', () => {
  it('canonical values pass through as-is', () => {
    expect(normaliseStatus('open')).toEqual({ status: 'open', statusRaw: 'open' });
    expect(normaliseStatus('in-progress')).toEqual({ status: 'in-progress', statusRaw: 'in-progress' });
    expect(normaliseStatus('blocked')).toEqual({ status: 'blocked', statusRaw: 'blocked' });
    expect(normaliseStatus('done')).toEqual({ status: 'done', statusRaw: 'done' });
  });

  it('canonical values are matched case-insensitively and trimmed', () => {
    expect(normaliseStatus(' Open ')).toEqual({ status: 'open', statusRaw: ' Open ' });
    expect(normaliseStatus('DONE')).toEqual({ status: 'done', statusRaw: 'DONE' });
  });

  it('maps aliases onto the canonical id (case-insensitive, trimmed)', () => {
    expect(normaliseStatus('todo')).toEqual({ status: 'open', statusRaw: 'todo' });
    expect(normaliseStatus('Doing')).toEqual({ status: 'in-progress', statusRaw: 'Doing' });
    expect(normaliseStatus('wip')).toEqual({ status: 'in-progress', statusRaw: 'wip' });
    expect(normaliseStatus('waiting')).toEqual({ status: 'blocked', statusRaw: 'waiting' });
    expect(normaliseStatus('on-hold')).toEqual({ status: 'blocked', statusRaw: 'on-hold' });
    expect(normaliseStatus('closed')).toEqual({ status: 'done', statusRaw: 'closed' });
    expect(normaliseStatus('completed')).toEqual({ status: 'done', statusRaw: 'completed' });
    expect(normaliseStatus(' Complete ')).toEqual({ status: 'done', statusRaw: ' Complete ' });
  });

  it('an unknown value keeps its raw form as the status (never coerced)', () => {
    expect(normaliseStatus('escalated')).toEqual({ status: 'escalated', statusRaw: 'escalated' });
  });

  it('missing (null/undefined/empty) status defaults to open with statusRaw null', () => {
    expect(normaliseStatus(undefined)).toEqual({ status: 'open', statusRaw: null });
    expect(normaliseStatus(null)).toEqual({ status: 'open', statusRaw: null });
    expect(normaliseStatus('')).toEqual({ status: 'open', statusRaw: null });
  });

  it('a whitespace-only status is blank too — defaults to open with statusRaw null', () => {
    expect(normaliseStatus('   ')).toEqual({ status: 'open', statusRaw: null });
    expect(normaliseStatus('\t\n')).toEqual({ status: 'open', statusRaw: null });
  });

  it('an unknown value is trimmed before becoming both status and statusRaw (web twin parity)', () => {
    expect(normaliseStatus(' Needs Review ')).toEqual({ status: 'Needs Review', statusRaw: 'Needs Review' });
  });
});

describe('taskRecordFrom — selection', () => {
  it('selects a note whose frontmatter type is task (case-insensitive, trimmed)', () => {
    const n = note(
      'Wiki/tasks/a.md',
      '---\ntitle: A\ntype: Task \nstatus: open\n---\nBody',
    );
    const rec = taskRecordFrom('Wiki/tasks/a.md', n);
    expect(rec).not.toBeNull();
    expect(rec?.title).toBe('A');
  });

  it('excludes a note with a different type', () => {
    const n = note('Wiki/notes/b.md', '---\ntitle: B\ntype: note\n---\nBody');
    expect(taskRecordFrom('Wiki/notes/b.md', n)).toBeNull();
  });

  it('excludes a note with no type at all', () => {
    const n = note('Wiki/notes/c.md', '---\ntitle: C\n---\nBody');
    expect(taskRecordFrom('Wiki/notes/c.md', n)).toBeNull();
  });

  it('excludes notes inside any folder segment named "templates" (case-insensitive), even with type: task', () => {
    const n = note(
      'Wiki/templates/task.md',
      '---\ntitle: Short imperative title\ntype: task\nstatus: open\n---\nBody',
    );
    expect(taskRecordFrom('Wiki/templates/task.md', n)).toBeNull();
    const n2 = note('Wiki/Templates/task.md', '---\ntype: task\n---\nBody');
    expect(taskRecordFrom('Wiki/Templates/task.md', n2)).toBeNull();
  });

  it('title falls back to the file name (parseNote rule) when frontmatter has no title', () => {
    const n = note('Wiki/tasks/untitled-thing.md', '---\ntype: task\nstatus: open\n---\nBody');
    const rec = taskRecordFrom('Wiki/tasks/untitled-thing.md', n);
    expect(rec?.title).toBe('untitled-thing');
  });
});

describe('taskRecordFrom — field normalisation', () => {
  it('formats an unquoted YAML date (parsed by gray-matter as a Date) as YYYY-MM-DD (UTC)', () => {
    const raw = [
      '---',
      'title: Deliver the plan',
      'created: 2026-09-15',
      'updated: 2026-09-16',
      'type: task',
      'status: open',
      'priority: P1',
      'owner: hung',
      'due: 2026-09-29',
      'raised: 2026-09-15',
      'tags: [action-item, planning]',
      '---',
      '# Deliver the plan',
    ].join('\n');
    const n = note('Wiki/tasks/deliver.md', raw);
    const rec = taskRecordFrom('Wiki/tasks/deliver.md', n) as TaskRecord;
    expect(rec.due).toBe('2026-09-29');
    expect(rec.created).toBe('2026-09-15');
    expect(rec.updated).toBe('2026-09-16');
    expect(rec.raised).toBe('2026-09-15');
    expect(rec.priority).toBe('P1');
    expect(rec.owner).toBe('hung');
    expect(rec.status).toBe('open');
    expect(rec.statusRaw).toBe('open');
    expect(rec.tags).toEqual(['action-item', 'planning']);
    expect(rec.path).toBe('Wiki/tasks/deliver.md');
  });

  it('a non-date scalar (e.g. due: none) passes through as a plain string', () => {
    const n = note(
      'Wiki/tasks/no-date.md',
      '---\ntitle: No date\ntype: task\nstatus: open\ndue: none\n---\nBody',
    );
    const rec = taskRecordFrom('Wiki/tasks/no-date.md', n) as TaskRecord;
    expect(rec.due).toBe('none');
  });

  it('empty/absent scalar fields normalise to null, not empty string', () => {
    const n = note(
      'Wiki/tasks/sparse.md',
      '---\ntitle: Sparse\ntype: task\nstatus: open\nowner: ""\n---\nBody',
    );
    const rec = taskRecordFrom('Wiki/tasks/sparse.md', n) as TaskRecord;
    expect(rec.owner).toBeNull();
    expect(rec.priority).toBeNull();
    expect(rec.due).toBeNull();
    expect(rec.raised).toBeNull();
    expect(rec.created).toBeNull();
    expect(rec.updated).toBeNull();
  });

  it('an unknown status is preserved verbatim as both status and statusRaw', () => {
    const n = note(
      'Wiki/tasks/escalated.md',
      '---\ntitle: Escalated\ntype: task\nstatus: escalated\n---\nBody',
    );
    const rec = taskRecordFrom('Wiki/tasks/escalated.md', n) as TaskRecord;
    expect(rec.status).toBe('escalated');
    expect(rec.statusRaw).toBe('escalated');
  });

  it('a missing status key defaults to open with statusRaw null', () => {
    const n = note('Wiki/tasks/no-status.md', '---\ntitle: No status\ntype: task\n---\nBody');
    const rec = taskRecordFrom('Wiki/tasks/no-status.md', n) as TaskRecord;
    expect(rec.status).toBe('open');
    expect(rec.statusRaw).toBeNull();
  });
});

describe('filterTasks', () => {
  const tasks: TaskRecord[] = [
    {
      path: 'Wiki/tasks/a.md', title: 'Deliver the budget plan', status: 'open', statusRaw: 'open',
      priority: 'P1', owner: 'hung', due: '2026-09-29', raised: '2026-09-15', created: '2026-09-15',
      updated: '2026-09-15', tags: ['planning'],
    },
    {
      path: 'Wiki/tasks/b.md', title: 'Work the QC issues list', status: 'blocked', statusRaw: 'waiting',
      priority: 'P2', owner: 'hung', due: null, raised: '2026-09-21', created: '2026-09-21',
      updated: '2026-09-21', tags: ['quality'],
    },
    {
      path: 'Wiki/tasks/sub/c.md', title: 'Source label material', status: 'open', statusRaw: 'open',
      priority: 'P3', owner: 'phuong', due: null, raised: '2026-09-21', created: '2026-09-21',
      updated: '2026-09-21', tags: ['material'],
    },
    {
      path: 'Wiki/tasks/d.md', title: 'Escalated fixture', status: 'escalated', statusRaw: 'escalated',
      priority: 'P1', owner: 'fixture', due: '2026-10-05', raised: '2026-09-10', created: '2026-09-10',
      updated: '2026-09-20', tags: [],
    },
  ];

  it('returns every task when no filters are given', () => {
    expect(filterTasks(tasks, {})).toHaveLength(4);
  });

  it('ignores empty/absent params', () => {
    expect(filterTasks(tasks, { folder: '', status: '', priority: '', owner: '', q: '' })).toHaveLength(4);
  });

  it('folder: strips leading/trailing slashes and keeps exact + subtree matches', () => {
    const out = filterTasks(tasks, { folder: '/Wiki/tasks/sub/' });
    expect(out.map((t) => t.path)).toEqual(['Wiki/tasks/sub/c.md']);
  });

  it('folder: a bare prefix like "Wiki/tasks" does not match "Wiki/tasks-other"', () => {
    const withSibling: TaskRecord[] = [
      ...tasks,
      { ...tasks[0], path: 'Wiki/tasks-other/x.md' },
    ];
    const out = filterTasks(withSibling, { folder: 'Wiki/tasks' });
    expect(out.some((t) => t.path === 'Wiki/tasks-other/x.md')).toBe(false);
  });

  it('status: query is normalised the same way, so an alias matches its canonical column', () => {
    const out = filterTasks(tasks, { status: 'waiting' });
    expect(out.map((t) => t.path)).toEqual(['Wiki/tasks/b.md']);
    const out2 = filterTasks(tasks, { status: 'blocked' });
    expect(out2.map((t) => t.path)).toEqual(['Wiki/tasks/b.md']);
  });

  it('status: unknown values compare case-insensitively against the raw status', () => {
    const out = filterTasks(tasks, { status: 'Escalated' });
    expect(out.map((t) => t.path)).toEqual(['Wiki/tasks/d.md']);
  });

  it('priority and owner match case-insensitively', () => {
    expect(filterTasks(tasks, { priority: 'p1' }).map((t) => t.path)).toEqual([
      'Wiki/tasks/a.md',
      'Wiki/tasks/d.md',
    ]);
    expect(filterTasks(tasks, { owner: 'HUNG' }).map((t) => t.path)).toEqual([
      'Wiki/tasks/a.md',
      'Wiki/tasks/b.md',
    ]);
  });

  it('q matches a case-insensitive substring of the title', () => {
    expect(filterTasks(tasks, { q: 'budget' }).map((t) => t.path)).toEqual(['Wiki/tasks/a.md']);
    expect(filterTasks(tasks, { q: 'QC' }).map((t) => t.path)).toEqual(['Wiki/tasks/b.md']);
  });

  it('combines multiple filters (AND)', () => {
    const out = filterTasks(tasks, { folder: 'Wiki/tasks', status: 'open', owner: 'hung' });
    expect(out.map((t) => t.path)).toEqual(['Wiki/tasks/a.md']);
  });
});

import { linkTarget, resolveTaskLinks } from './tasks.js';
import { issueRecordFrom, resolveIssues } from './issues.js';

describe('linkTarget / task issue+parent (FR-25)', () => {
  it('extracts the target from wikilink forms and bare names', () => {
    expect(linkTarget('[[Issues/foo|x]]')).toBe('Issues/foo');
    expect(linkTarget('[[foo#h]]')).toBe('foo');
    expect(linkTarget('foo')).toBe('foo');
    expect(linkTarget('[[ ]]')).toBeNull();
    expect(linkTarget(null)).toBeNull();
  });

  it('taskRecordFrom keeps issue/parent raw, handling the nested-array shape', () => {
    const t = taskRecordFrom('T/a.md', note('T/a.md', '---\ntype: task\nissue: "[[Issues/foo|x]]"\nparent: [[T/b]]\n---\nbody'))!;
    expect(t.issueRaw).toBe('[[Issues/foo|x]]');
    expect(t.parentRaw).toBe('[[T/b]]');
    expect(t.issue).toBeNull();
    expect(t.parent).toBeNull();
    const none = taskRecordFrom('T/c.md', note('T/c.md', '---\ntype: task\n---\n'))!;
    expect(none.issueRaw).toBeNull();
    expect(none.parentRaw).toBeNull();
  });

  it('resolveTaskLinks resolves through the callback, null when broken', () => {
    const t = taskRecordFrom('T/a.md', note('T/a.md', '---\ntype: task\nissue: "[[foo]]"\nparent: "[[gone]]"\n---\n'))!;
    const [r] = resolveTaskLinks([t], (x) => (x === 'foo' ? 'Issues/foo.md' : undefined));
    expect(r.issue).toBe('Issues/foo.md');
    expect(r.parent).toBeNull();
    expect(r.parentRaw).toBe('[[gone]]');
  });

  it('body links: linksRaw at index time, links resolved deduped/self/dangling dropped', () => {
    const t = taskRecordFrom('T/a.md', note('T/a.md', '---\ntype: task\n---\nsee [[foo]] [[foo]] [[T/a]] [[gone]] [[bar|x]]'))!;
    expect(t.links).toEqual([]);
    expect(t.linksRaw).toEqual(expect.arrayContaining(['foo', 'gone', 'bar']));
    const map: Record<string, string> = { foo: 'N/foo.md', 'T/a': 'T/a.md', bar: 'N/foo.md' };
    const [r] = resolveTaskLinks([t], (x) => map[x]);
    expect(r.links).toEqual(['N/foo.md']);
  });
});

describe('issueRecordFrom (FR-25)', () => {
  const mk = (rel: string, fm: string) => issueRecordFrom(rel, note(rel, `---\n${fm}\n---\nbody`));

  it('selects type: issue, case/trim-insensitive, excludes templates and other types', () => {
    expect(mk('Issues/a.md', 'type: " Issue "')?.path).toBe('Issues/a.md');
    expect(mk('Issues/templates/a.md', 'type: issue')).toBeNull();
    expect(mk('Issues/a.md', 'type: task')).toBeNull();
  });

  it('normalises status and defaults to open', () => {
    expect(mk('I/a.md', 'type: issue\nstatus: doing')).toMatchObject({ status: 'in-progress', statusRaw: 'doing' });
    expect(mk('I/a.md', 'type: issue')).toMatchObject({ status: 'open', statusRaw: null });
  });

  it('related accepts list, scalar and nested-array shapes', () => {
    expect(mk('I/a.md', 'type: issue\nrelated: ["[[I/b]]", "[[c|x]]"]')!.relatedRaw).toEqual(['[[I/b]]', '[[c|x]]']);
    expect(mk('I/a.md', 'type: issue\nrelated: "[[I/b]]"')!.relatedRaw).toEqual(['[[I/b]]']);
    expect(mk('I/a.md', 'type: issue\nrelated: [[I/b]]')!.relatedRaw).toEqual(['[[I/b]]']);
    expect(mk('I/a.md', 'type: issue')!.relatedRaw).toEqual([]);
  });

  it('resolveIssues dedupes, drops self, unresolved and non-issue targets', () => {
    const a = mk('I/a.md', 'type: issue\nrelated: ["[[b]]", "[[I/b]]", "[[a]]", "[[nope]]", "[[task]]"]')!;
    const b = mk('I/b.md', 'type: issue')!;
    const map: Record<string, string> = { b: 'I/b.md', 'I/b': 'I/b.md', a: 'I/a.md', task: 'T/t.md' };
    const out = resolveIssues([a, b], (x) => map[x]);
    expect(out[0].related).toEqual(['I/b.md']);
    expect(out[0].relatedRaw).toHaveLength(5);
  });

  it('body links: linksRaw kept, links resolved deduped/self/dangling dropped', () => {
    const a = issueRecordFrom('I/a.md', note('I/a.md', '---\ntype: issue\n---\n[[x]] [[x]] [[a]] [[nope]] [[y]]'))!;
    expect(a.links).toEqual([]);
    expect(a.linksRaw).toEqual(expect.arrayContaining(['x', 'a', 'nope', 'y']));
    const map: Record<string, string> = { x: 'N/x.md', a: 'I/a.md', y: 'N/y.md' };
    expect(resolveIssues([a], (t) => map[t])[0].links).toEqual(['N/x.md', 'N/y.md']);
  });
});

describe('blocked_by / depends_on', () => {
  const mkT = (fm: string) => taskRecordFrom('T/a.md', note('T/a.md', `---\ntype: task\n${fm}\n---\n`))!;
  const mkI = (fm: string) => issueRecordFrom('I/a.md', note('I/a.md', `---\ntype: issue\n${fm}\n---\n`))!;
  const map: Record<string, string> = { phuong: 'N/phuong.md', b: 'N/b.md', a: 'T/a.md', x: 'N/x.md' };
  const cases: Array<[string, (fm: string) => { blockedByRaw: string[] }]> = [
    ['task', mkT],
    ['issue', mkI],
  ];
  for (const [name, mk] of cases) {
    it(`${name}: scalar with prose, multiple links in one value`, () => {
      expect(mk('blocked_by: "[[phuong]] — the quotation (see later)"').blockedByRaw).toEqual(['[[phuong]]']);
      expect(mk('blocked_by: "[[phuong]] and [[b]]"').blockedByRaw).toEqual(['[[phuong]]', '[[b]]']);
    });
    it(`${name}: list, depends_on alias merged, nested-array quirk`, () => {
      expect(mk('blocked_by: ["[[phuong]] note", "[[b]]"]').blockedByRaw).toEqual(['[[phuong]]', '[[b]]']);
      expect(mk('blocked_by: "[[phuong]]"\ndepends_on: "[[b]]"').blockedByRaw).toEqual(['[[phuong]]', '[[b]]']);
      expect(mk('blocked_by: [[phuong]]').blockedByRaw).toEqual(['[[phuong]]']);
      expect(mk('depends_on: [[b]]').blockedByRaw).toEqual(['[[b]]']);
      expect(mk('owner: x').blockedByRaw).toEqual([]);
    });
  }
  it('resolves alias/heading, drops self/unresolved, dedupes (tasks)', () => {
    const t = mkT('blocked_by: ["[[x|alias]]", "[[x#h]]", "[[a]]", "[[nope]]", "[[b]]"]');
    expect(t.blockedBy).toEqual([]);
    expect(resolveTaskLinks([t], (k) => map[k])[0].blockedBy).toEqual(['N/x.md', 'N/b.md']);
  });
  it('resolves alias/heading, drops self/unresolved, dedupes (issues)', () => {
    const i = mkI('blocked_by: ["[[x|alias]]", "[[x#h]]"]\ndepends_on: ["[[a]]", "[[nope]]", "[[b]]", "[[b]]"]');
    expect(i.blockedBy).toEqual([]);
    expect(resolveIssues([i], (k) => ({ ...map, a: 'I/a.md' })[k])[0].blockedBy).toEqual(['N/x.md', 'N/b.md']);
  });
});
