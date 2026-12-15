import { Router } from 'express';
import { asyncHandler } from '../middleware/error.js';
import { requireAuth } from '../middleware/auth.js';
import { qmd } from '../services/search.js';
import { resolveLink } from '../services/links.js';
import { resolveIssues, type IssueRecord } from '../services/issues.js';
import { resolveTaskLinks, type TaskRecord } from '../services/tasks.js';

/**
 * Issue mind map (PRD FR-25). Backed by the QMD index's `issues`/`tasks` maps;
 * links are resolved here, per request, against the current link graph.
 */
export const issuesRouter = Router();
issuesRouter.use(requireAuth);

/** Shared with GET /api/v1/issues. `folder` filters issues only; tasks are always ALL. */
export async function listIssues(query: Record<string, unknown>): Promise<{ issues: IssueRecord[]; tasks: TaskRecord[] }> {
  const folder = typeof query.folder === 'string' ? query.folder.replace(/^\/+|\/+$/g, '') : '';
  const all = resolveIssues(await qmd.allIssues(), resolveLink);
  const issues = folder ? all.filter((i) => i.path === folder || i.path.startsWith(folder + '/')) : all;
  const tasks = resolveTaskLinks(await qmd.allTasks(), resolveLink);
  return { issues, tasks };
}

issuesRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    res.json(await listIssues(req.query as Record<string, unknown>));
  }),
);
