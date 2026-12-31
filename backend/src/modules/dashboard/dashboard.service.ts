import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma.js';
import { buildRepositoryAccessWhere } from '../auth/access.js';

export interface DashboardOverviewStats {
  totalRepositories: number;
  totalPullRequests: number;
  totalReviews: number;
  totalIssues: number;
  criticalIssues: number;
  highIssues: number;
  mediumIssues: number;
  lowIssues: number;
  averageRiskScore: number;
  recommendations: {
    approve: number;
    requestChanges: number;
    comment: number;
  };
  recentReviews: Array<{
    id: string;
    prId: string;
    prNumber: number;
    prTitle: string;
    repoFullName: string;
    status: string;
    recommendation: string;
    riskScore: number | null;
    totalIssues: number;
    criticalIssues: number;
    createdAt: Date;
  }>;
}

/** Mirrors `verdictOf` in frontend/js/format.js: status wins over recommendation. */
const VERDICT_SQL = {
  none: Prisma.sql`s.id IS NULL`,
  running: Prisma.sql`s.status IN ('PENDING', 'IN_PROGRESS')`,
  failed: Prisma.sql`s.status = 'FAILED'`,
  approve: Prisma.sql`s.status = 'COMPLETED' AND s.recommendation = 'APPROVE'`,
  changes: Prisma.sql`s.status = 'COMPLETED' AND s.recommendation = 'REQUEST_CHANGES'`,
  comment: Prisma.sql`s.status = 'COMPLETED' AND s.recommendation = 'COMMENT'`,
  scored: Prisma.sql`s.status = 'COMPLETED' AND s."riskScore" IS NOT NULL`,
};
const SORT_SQL = {
  recent: Prisma.sql`p."updatedAt" DESC`,
  risk: Prisma.sql`s."riskScore" DESC NULLS LAST, p."updatedAt" DESC`,
  reviewed: Prisma.sql`s."createdAt" DESC NULLS LAST`,
};
export const PR_VERDICTS = Object.keys(VERDICT_SQL) as Array<keyof typeof VERDICT_SQL>;
export const PR_SORTS = Object.keys(SORT_SQL) as Array<keyof typeof SORT_SQL>;
export const PR_STATES = ['OPEN', 'CLOSED', 'MERGED'] as const;

export interface PullRequestFilters {
  repoId?: string;
  search?: string;
  state?: (typeof PR_STATES)[number];
  verdict?: keyof typeof VERDICT_SQL;
  sort?: keyof typeof SORT_SQL;
}

export class DashboardService {
  /**
   * Aggregate KPI stats for the dashboard overview.
   * Every query is scoped to repositories the caller can access, and the
   * aggregation happens in PostgreSQL instead of loading every session.
   */
  public static async getOverviewStats(userId: string): Promise<DashboardOverviewStats> {
    const repositoryWhere = await buildRepositoryAccessWhere(userId);
    const sessionWhere = { pullRequest: { repository: repositoryWhere } };

    const [totalRepositories, totalPullRequests, totalReviews, totals, byRecommendation, recentSessions] =
      await Promise.all([
        prisma.repository.count({ where: repositoryWhere }),
        prisma.pullRequest.count({ where: { repository: repositoryWhere } }),
        prisma.reviewSession.count({ where: sessionWhere }),
        prisma.reviewSession.aggregate({
          where: { ...sessionWhere, status: 'COMPLETED' },
          _count: { _all: true },
          _avg: { riskScore: true },
          _sum: {
            totalIssues: true,
            criticalIssues: true,
            highIssues: true,
            mediumIssues: true,
            lowIssues: true,
          },
        }),
        prisma.reviewSession.groupBy({
          by: ['recommendation'],
          where: { ...sessionWhere, status: 'COMPLETED' },
          _count: { _all: true },
        }),
        prisma.reviewSession.findMany({
          where: sessionWhere,
          take: 8,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            prId: true,
            status: true,
            recommendation: true,
            riskScore: true,
            totalIssues: true,
            criticalIssues: true,
            createdAt: true,
            pullRequest: {
              select: {
                number: true,
                title: true,
                repository: { select: { fullName: true } },
              },
            },
          },
        }),
      ]);

    const recommendations = { approve: 0, requestChanges: 0, comment: 0 };
    for (const entry of byRecommendation) {
      const count = entry._count._all;
      if (entry.recommendation === 'APPROVE') recommendations.approve = count;
      else if (entry.recommendation === 'REQUEST_CHANGES') recommendations.requestChanges = count;
      else if (entry.recommendation === 'COMMENT') recommendations.comment = count;
    }

    const completedCount = totals._count._all;

    return {
      totalRepositories,
      totalPullRequests,
      totalReviews,
      totalIssues: totals._sum.totalIssues ?? 0,
      criticalIssues: totals._sum.criticalIssues ?? 0,
      highIssues: totals._sum.highIssues ?? 0,
      mediumIssues: totals._sum.mediumIssues ?? 0,
      lowIssues: totals._sum.lowIssues ?? 0,
      averageRiskScore:
        completedCount > 0 ? Math.round(totals._avg.riskScore ?? 0) : 0,
      recommendations,
      recentReviews: recentSessions.map((session) => ({
        id: session.id,
        prId: session.prId,
        prNumber: session.pullRequest.number,
        prTitle: session.pullRequest.title,
        repoFullName: session.pullRequest.repository.fullName,
        status: session.status,
        recommendation: session.recommendation,
        riskScore: session.riskScore,
        totalIssues: session.totalIssues,
        criticalIssues: session.criticalIssues,
        createdAt: session.createdAt,
      })),
    };
  }

  /**
   * One page of pull requests, each with its latest review, plus the total that
   * matches. Filtering and sorting look at the *latest* review, which Prisma
   * cannot express, so the page of ids comes from SQL.
   */
  public static async listPullRequests(
    userId: string,
    filters: PullRequestFilters = {},
    pagination: { limit: number; offset: number } = { limit: 50, offset: 0 }
  ) {
    const repositories = await prisma.repository.findMany({
      where: { AND: [await buildRepositoryAccessWhere(userId), ...(filters.repoId ? [{ id: filters.repoId }] : [])] },
      select: { id: true },
    });
    if (repositories.length === 0) return { pullRequests: [], total: 0 };

    const conditions = [Prisma.sql`p."repoId" = ANY(${repositories.map(({ id }) => id)})`];
    if (filters.state) conditions.push(Prisma.sql`p.state::text = ${filters.state}`);
    if (filters.verdict) conditions.push(VERDICT_SQL[filters.verdict]);
    const search = filters.search?.trim().toLowerCase();
    const number = /^#(\d{1,9})$/.exec(search ?? '')?.[1];
    if (number) {
      conditions.push(Prisma.sql`p.number = ${Number(number)}`);
    } else if (search) {
      // strpos, not LIKE: "%" and "_" in a title are ordinary characters.
      conditions.push(
        Prisma.sql`strpos(lower(concat('#', p.number, ' ', p.title, ' ', p.author, ' ', r."fullName")), ${search}) > 0`
      );
    }

    const from = Prisma.sql`
      FROM pull_requests p
      JOIN repositories r ON r.id = p."repoId"
      LEFT JOIN LATERAL (
        SELECT id, status::text, recommendation::text, "riskScore", "createdAt"
        FROM review_sessions WHERE "prId" = p.id ORDER BY "createdAt" DESC LIMIT 1
      ) s ON true
      WHERE ${Prisma.join(conditions, ' AND ')}`;

    const [rows, [{ total }]] = await Promise.all([
      prisma.$queryRaw<Array<{ id: string }>>`
        SELECT p.id ${from} ORDER BY ${SORT_SQL[filters.sort ?? 'recent']}, p.id
        LIMIT ${pagination.limit} OFFSET ${pagination.offset}`,
      prisma.$queryRaw<Array<{ total: number }>>`SELECT count(*)::int AS total ${from}`,
    ]);

    const found = await prisma.pullRequest.findMany({
      where: { id: { in: rows.map(({ id }) => id) } },
      include: {
        repository: { select: { id: true, name: true, fullName: true, owner: true } },
        reviewSessions: {
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            riskScore: true,
            recommendation: true,
            totalIssues: true,
            criticalIssues: true,
            highIssues: true,
            aiModel: true,
            createdAt: true,
          },
        },
      },
    });
    const byId = new Map(found.map((pr) => [pr.id, pr]));
    const pullRequests = rows.map(({ id }) => byId.get(id)).filter((pr) => pr !== undefined);
    return { pullRequests, total };
  }

  /** What the overview highlights, counted over every pull request. */
  public static async getHighlights(userId: string) {
    const access = await buildRepositoryAccessWhere(userId);
    const [blocked, running, timeline, autoReviewOn] = await Promise.all([
      this.listPullRequests(userId, { verdict: 'changes', state: 'OPEN', sort: 'risk' }, { limit: 5, offset: 0 }),
      this.listPullRequests(userId, { verdict: 'running' }, { limit: 3, offset: 0 }),
      this.listPullRequests(userId, { verdict: 'scored', sort: 'reviewed' }, { limit: 40, offset: 0 }),
      prisma.repository.count({ where: { AND: [access, { autoReviewEnabled: true }] } }),
    ]);
    return { blocked, running, timeline: timeline.pullRequests, autoReviewOn };
  }
}
