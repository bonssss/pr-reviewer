import { Response } from 'express';
import { DashboardService, PR_SORTS, PR_STATES, PR_VERDICTS } from './dashboard.service.js';
import { AuthenticatedRequest } from '../auth/auth.types.js';
import { logger } from '../../config/logger.js';
import { parsePagination } from '../../utils/errors.js';

/** Unknown filter values are ignored, like an absent filter. */
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  allowed.find((candidate) => candidate === value);

export class DashboardController {
  /** GET /api/dashboard/stats */
  public static async getStats(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const [stats, highlights] = await Promise.all([
        DashboardService.getOverviewStats(req.user!.userId),
        DashboardService.getHighlights(req.user!.userId),
      ]);
      res.status(200).json({ stats, highlights });
    } catch (error) {
      logger.error({ error }, 'Failed to fetch dashboard overview stats');
      throw error;
    }
  }

  /** GET /api/dashboard/prs */
  public static async getPullRequests(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const repoId = typeof req.query.repoId === 'string' ? req.query.repoId : undefined;
      const search =
        typeof req.query.search === 'string' ? req.query.search.slice(0, 200) : undefined;
      const pagination = parsePagination(req.query, { limit: 50, maxLimit: 200 });

      const { pullRequests, total } = await DashboardService.listPullRequests(
        req.user!.userId,
        {
          repoId,
          search,
          state: oneOf(req.query.state, PR_STATES),
          verdict: oneOf(req.query.verdict, PR_VERDICTS),
          sort: oneOf(req.query.sort, PR_SORTS),
        },
        pagination
      );

      res.status(200).json({
        pullRequests,
        total,
        limit: pagination.limit,
        offset: pagination.offset,
      });
    } catch (error) {
      logger.error({ error }, 'Failed to list pull requests for dashboard');
      throw error;
    }
  }
}
