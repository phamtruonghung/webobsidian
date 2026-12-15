import assert from 'node:assert/strict';
import { test } from 'node:test';
import matter from 'gray-matter';
import type { IssueRecord } from '../src/lib/api';
import {
  addRelated,
  defaultIssueFolder,
  newNoteContent,
  readFrontmatterList,
  removeRelated,
  setFrontmatterList,
  setFrontmatterTitle,
  wikilinkFor,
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
    links: [],
    linksRaw: [],
    tags: [],
    created: null,
    updated: null,
    ...o,
  };
}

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

test('defaultIssueFolder', () => {
  assert.equal(defaultIssueFolder([]), 'Issues');
  assert.equal(defaultIssueFolder([issue('A/x.md'), issue('B/y.md'), issue('B/z.md')]), 'B');
  assert.equal(defaultIssueFolder([issue('B/y.md'), issue('A/x.md')]), 'A');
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
