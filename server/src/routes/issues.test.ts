import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, promises as fsp, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wo-issues-data-'));
const vaultDir = mkdtempSync(path.join(os.tmpdir(), 'wo-issues-vault-'));
process.env.DATA_DIR = dataDir;

const { settings } = vi.hoisted(() => ({
  settings: {
    vault: { path: '', allowedRoots: [] as string[], trash: '.trash', deleteMode: 'trash' as const, attachmentDir: 'attachments' },
    git: {
      enabled: false, remote: '', branch: 'main', token: '', authorName: 'Tester', authorEmail: 't@example.com',
      autoSync: false, autoCommitOnSave: false, intervalSec: 300, lfsPatterns: [] as string[],
    },
    search: { fuzzy: 0.2, prefix: true, indexFrontmatter: true },
    api: { keys: [] as { id: string; name: string; hash: string; prefix: string; scopes: string[]; createdAt: string; lastUsed: string | null }[], rateLimitPerMin: 120 },
    auth: { userPasswordHash: '', passwordHash: '', jwtSecret: 'x'.repeat(64) },
  },
}));
settings.vault.path = vaultDir;

vi.mock('../services/settings.js', () => ({
  getSettings: vi.fn(async () => settings),
  updateSettings: vi.fn(async (mutator: (d: typeof settings) => void) => {
    await mutator(settings);
    return settings;
  }),
}));
vi.mock('../services/git.js', () => ({ scheduleAutoCommitOnSave: vi.fn() }));

const FILES: Record<string, string> = {
  'Issues/power.md': '---\ntype: issue\ntitle: Power\nrelated: ["[[Issues/network|net]]", "[[Issues/power]]", "[[Wiki/tasks/t1]]", "[[ghost]]"]\n---\nSee [[network]] and [[Issues/network]] and [[power]] and [[nobody]] and [[t1]].',
  'Issues/network.md': '---\ntype: issue\ntitle: Network\nrelated: "[[power]]"\n---\n',
  'Other/misc.md': '---\ntype: issue\nblocked_by: [[power]]\n---\n',
  'Issues/templates/issue.md': '---\ntype: issue\n---\n',
  'Wiki/tasks/t1.md': '---\ntype: task\nissue: "[[Issues/power|P]]"\n---\n',
  'Wiki/tasks/t2.md': '---\ntype: task\nissue: "[[Issues/power]]"\nparent: "[[t1]]"\n---\nDepends on [[t1]] [[t1]] [[t2]] [[ghost]] [[power]].',
  'Wiki/tasks/t3.md': '---\ntype: task\nissue: "[[missing]]"\n---\n',
  'Wiki/tasks/t4.md': '---\ntype: task\nblocked_by: "[[t1]] — waiting (see [[ghost]])"\ndepends_on: ["[[t4]]", "[[Issues/power|P]]"]\n---\n',
};

let base: string;
let server: http.Server;
let COOKIE_NAME: string;
let ownerToken: string;
let readKey: string;
let noScopeKey: string;

beforeAll(async () => {
  for (const [rel, content] of Object.entries(FILES)) {
    await fsp.mkdir(path.dirname(path.join(vaultDir, rel)), { recursive: true });
    await fsp.writeFile(path.join(vaultDir, rel), content, 'utf8');
  }
  const authMod = await import('../services/auth.js');
  const apikeysMod = await import('../services/apikeys.js');
  const authMw = await import('../middleware/auth.js');
  const searchMod = await import('../services/search.js');
  const linksMod = await import('../services/links.js');
  const { issuesRouter } = await import('./issues.js');
  const { tasksRouter } = await import('./tasks.js');
  const { agentRouter } = await import('./agent.js');
  const { errorHandler } = await import('../middleware/error.js');

  COOKIE_NAME = authMw.COOKIE_NAME;
  ownerToken = await authMod.issueToken();
  readKey = (await apikeysMod.createKey('read-agent', ['read'])).raw;
  noScopeKey = (await apikeysMod.createKey('write-only-agent', ['write'])).raw;

  await searchMod.qmd.build();
  await linksMod.buildLinkGraph();

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/issues', issuesRouter);
  app.use('/api/tasks', tasksRouter);
  app.use('/api/v1', agentRouter);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(vaultDir, { recursive: true, force: true });
});

const auth = () => ({ Cookie: `${COOKIE_NAME}=${ownerToken}` });
type Rec = { path: string; links?: string[]; linksRaw?: string[]; related?: string[]; issue?: string | null; parent?: string | null; issueRaw?: string | null };

describe('GET /api/issues blocked_by', () => {
  it('resolves blockedBy for tasks and issues', async () => {
    const body = await (await fetch(`${base}/api/issues`, { headers: auth() })).json();
    const t4 = body.tasks.find((x: Rec) => x.path === 'Wiki/tasks/t4.md');
    expect(t4.blockedByRaw).toEqual(['[[t1]]', '[[ghost]]', '[[t4]]', '[[Issues/power|P]]']);
    expect(t4.blockedBy).toEqual(['Wiki/tasks/t1.md', 'Issues/power.md']);
    const misc = body.issues.find((x: Rec) => x.path === 'Other/misc.md');
    expect(misc.blockedByRaw).toEqual(['[[power]]']);
    expect(misc.blockedBy).toEqual(['Issues/power.md']);
  });
});

describe('GET /api/issues', () => {
  it('401s without a session cookie', async () => {
    expect((await fetch(`${base}/api/issues`)).status).toBe(401);
  });

  it('returns issues (no templates) with related resolved, deduped, issues only', async () => {
    const body = await (await fetch(`${base}/api/issues`, { headers: auth() })).json();
    expect(body.issues.map((i: Rec) => i.path)).toEqual(['Issues/network.md', 'Issues/power.md', 'Other/misc.md']);
    const power = body.issues.find((i: Rec) => i.path === 'Issues/power.md');
    expect(power.related).toEqual(['Issues/network.md']);
    expect(power.relatedRaw).toHaveLength(4);
    const net = body.issues.find((i: Rec) => i.path === 'Issues/network.md');
    expect(net.related).toEqual(['Issues/power.md']);
  });

  it('issues: body links resolved, deduped, self and dangling dropped', async () => {
    const body = await (await fetch(`${base}/api/issues`, { headers: auth() })).json();
    const power = body.issues.find((i: Rec) => i.path === 'Issues/power.md');
    expect(power.links).toEqual(['Issues/network.md', 'Wiki/tasks/t1.md']);
    expect(power.linksRaw).toEqual(expect.arrayContaining(['network', 'nobody', 'power']));
  });

  it('tasks: body links resolved, deduped, self and dangling dropped', async () => {
    const body = await (await fetch(`${base}/api/issues`, { headers: auth() })).json();
    const t2 = body.tasks.find((x: Rec) => x.path === 'Wiki/tasks/t2.md');
    expect(t2.links).toEqual(['Wiki/tasks/t1.md', 'Issues/power.md']);
    expect(t2.linksRaw).toEqual(expect.arrayContaining(['t1', 'ghost']));
    expect(body.tasks.find((x: Rec) => x.path === 'Wiki/tasks/t4.md').links).toEqual([]);
  });

  it('returns ALL tasks with issue/parent resolved (null when broken)', async () => {
    const body = await (await fetch(`${base}/api/issues`, { headers: auth() })).json();
    const t = (p: string): Rec => body.tasks.find((x: Rec) => x.path === p);
    expect(body.tasks).toHaveLength(4);
    expect(t('Wiki/tasks/t1.md').issue).toBe('Issues/power.md');
    expect(t('Wiki/tasks/t2.md').parent).toBe('Wiki/tasks/t1.md');
    expect(t('Wiki/tasks/t3.md').issue).toBeNull();
    expect(t('Wiki/tasks/t3.md').issueRaw).toBe('[[missing]]');
    expect(t('Wiki/tasks/t4.md').issueRaw).toBeNull();
  });

  it('folder filters issues but not tasks', async () => {
    const body = await (await fetch(`${base}/api/issues?folder=Issues`, { headers: auth() })).json();
    expect(body.issues.map((i: Rec) => i.path)).toEqual(['Issues/network.md', 'Issues/power.md']);
    expect(body.tasks).toHaveLength(4);
  });

  it('GET /api/tasks also returns resolved issue/parent', async () => {
    const body = await (await fetch(`${base}/api/tasks`, { headers: auth() })).json();
    expect(body.tasks.find((x: Rec) => x.path === 'Wiki/tasks/t2.md').issue).toBe('Issues/power.md');
  });
});

describe('GET /api/v1/issues', () => {
  it('401s without a key', async () => {
    expect((await fetch(`${base}/api/v1/issues`)).status).toBe(401);
  });
  it('403s without the read scope', async () => {
    expect((await fetch(`${base}/api/v1/issues`, { headers: { 'X-API-Key': noScopeKey } })).status).toBe(403);
  });
  it('200s with a read key', async () => {
    const res = await fetch(`${base}/api/v1/issues?folder=Issues`, { headers: { 'X-API-Key': readKey } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issues).toHaveLength(2);
    expect(body.tasks).toHaveLength(4);
  });
});
