import { z } from 'zod';
import { prisma } from '../../db/prisma.js';
import { logger } from '../../config/logger.js';
import { GitHubService } from '../github/github.service.js';
import { buildRepositoryAccessWhere } from '../auth/access.js';
import { notFound } from '../../utils/errors.js';

export interface ListRepositoriesFilter {
  search?: string;
  autoReviewEnabled?: boolean;
}

const REPOSITORY_SUMMARY_SELECT = {
  id: true,
  githubRepoId: true,
  name: true,
  fullName: true,
  owner: true,
  isPrivate: true,
  defaultBranch: true,
  webhookActive: true,
  autoReviewEnabled: true,
  customPrompt: true,
  createdAt: true,
  updatedAt: true,
  installation: {
    select: {
      id: true,
      installationId: true,
      accountName: true,
      accountType: true,
      isSuspended: true,
    },
  },
  _count: { select: { pullRequests: true } },
} as const;

export class RepositoryService {
  /** List repositories the caller is allowed to see, with review metrics. */
  public static async listRepositories(
    userId: string,
    filters?: ListRepositoriesFilter,
    pagination: { limit: number; offset: number } = { limit: 50, offset: 0 }
  ) {
    const access = await buildRepositoryAccessWhere(userId);

    const searchFilter = filters?.search
      ? {
          OR: [
            { name: { contains: filters.search, mode: 'insensitive' as const } },
            { fullName: { contains: filters.search, mode: 'insensitive' as const } },
            { owner: { contains: filters.search, mode: 'insensitive' as const } },
          ],
        }
      : {};

    const where = {
      AND: [
        access,
        searchFilter,
        ...(filters?.autoReviewEnabled !== undefined
          ? [{ autoReviewEnabled: filters.autoReviewEnabled }]
          : []),
      ],
    };

    const [total, repositories] = await Promise.all([
      prisma.repository.count({ where }),
      prisma.repository.findMany({
        where,
        select: {
          ...REPOSITORY_SUMMARY_SELECT,
          pullRequests: {
            take: 3,
            orderBy: { updatedAt: 'desc' },
            select: {
              id: true,
              number: true,
              title: true,
              state: true,
              author: true,
              updatedAt: true,
              reviewSessions: {
                take: 1,
                orderBy: { createdAt: 'desc' },
                select: {
                  id: true,
                  status: true,
                  riskScore: true,
                  recommendation: true,
                  createdAt: true,
                },
              },
            },
          },
        },
        // By name: changing a setting must not move a repository to another page.
        orderBy: { fullName: 'asc' },
        take: pagination.limit,
        skip: pagination.offset,
      }),
    ]);
    return { repositories, total };
  }

  /** Every accessible repository, only as much as a filter menu needs. */
  public static async listNames(userId: string) {
    return prisma.repository.findMany({
      where: await buildRepositoryAccessWhere(userId),
      select: { id: true, fullName: true },
      orderBy: { fullName: 'asc' },
    });
  }

  /** Single repository (tenant already verified by middleware). */
  public static async getRepositoryById(userId: string, id: string) {
    const repository = await prisma.repository.findFirst({
      where: { AND: [{ id }, await buildRepositoryAccessWhere(userId)] },
      include: {
        installation: true,
        pullRequests: {
          orderBy: { number: 'desc' },
          take: 100,
          include: {
            reviewSessions: {
              orderBy: { createdAt: 'desc' },
              take: 10,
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
        },
      },
    });

    if (!repository) {
      throw notFound('Repository not found');
    }

    return repository;
  }

  /** Update repository settings after the caller's access has been verified. */
  public static async updateRepository(
    userId: string,
    id: string,
    data: {
      autoReviewEnabled?: boolean;
      customPrompt?: string | null;
    }
  ) {
    const repository = await prisma.repository.findFirst({
      where: { AND: [{ id }, await buildRepositoryAccessWhere(userId)] },
      select: { id: true },
    });

    if (!repository) {
      throw notFound('Repository not found');
    }

    const updated = await prisma.repository.update({
      where: { id },
      data: {
        ...(data.autoReviewEnabled !== undefined && { autoReviewEnabled: data.autoReviewEnabled }),
        ...(data.customPrompt !== undefined && { customPrompt: data.customPrompt }),
      },
    });

    logger.info({ repoId: id, changes: data }, 'Updated repository configuration');
    return updated;
  }

  /**
   * Syncs pull requests of every connected repository the user can open.
   * One failing repository does not stop the others.
   */
  public static async syncPullRequests(userId: string): Promise<{ failed: string[] }> {
    if (!GitHubService.isConfigured()) return { failed: [] };

    const queue = await prisma.repository.findMany({
      where: {
        AND: [
          await buildRepositoryAccessWhere(userId),
          { webhookActive: true, installation: { isSuspended: false } },
        ],
      },
      select: {
        id: true,
        owner: true,
        name: true,
        fullName: true,
        installation: { select: { installationId: true } },
      },
    });
    const failed: string[] = [];

    const work = async () => {
      for (let repo = queue.shift(); repo; repo = queue.shift()) {
        try {
          await GitHubService.syncPullRequests(repo, repo.installation!.installationId);
        } catch (error) {
          logger.warn({ error, repo: repo.fullName }, 'Pull request sync failed');
          failed.push(repo.fullName);
        }
      }
    };
    await Promise.all(Array.from({ length: 5 }, work));

    return { failed };
  }

  /**
   * Manually sync repositories for an installation. The route middleware has
   * already verified the caller is linked to this installation.
   */
  public static async syncRepositoriesFromInstallation(
    userId: string,
    installationId: string | number | bigint
  ) {
    const { installation } = await GitHubService.syncInstallationRepositories(BigInt(installationId));

    // The installation may hold repositories this user cannot open on GitHub.
    const repositories = await prisma.repository.findMany({
      where: { AND: [{ installationId: installation.id }, await buildRepositoryAccessWhere(userId)] },
    });
    return { installation, repositories };
  }
}

export const uuidSchema = z.string().uuid();
