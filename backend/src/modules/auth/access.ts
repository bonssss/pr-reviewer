import { Installation, PullRequest, Repository, ReviewSession } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma.js';

/**
 * Tenant boundary helpers.
 *
 * A signed-in developer may access:
 *  - repositories explicitly linked to their user account (`ownerUserId`), and
 *  - every repository belonging to a GitHub App installation they installed /
 *    were granted access to (tracked in `UserInstallation`), limited to the
 *    repositories GitHub says that user can open.
 *
 * Everything else is invisible. Reads return 404 (not 403) so the API never
 * leaks the existence of other tenants' resources.
 */
export async function getAccessibleInstallationIds(userId: string): Promise<string[]> {
  const links = await prisma.userInstallation.findMany({
    where: { userId },
    select: { installationId: true },
  });

  return links.map((link) => link.installationId);
}

export async function buildRepositoryAccessWhere(
  userId: string
): Promise<Prisma.RepositoryWhereInput> {
  const links = await prisma.userInstallation.findMany({
    where: { userId },
    select: { installationId: true, restricted: true, githubRepoIds: true },
  });

  const clauses: Prisma.RepositoryWhereInput[] = [{ ownerUserId: userId }];

  const open = links.filter((link) => !link.restricted).map((link) => link.installationId);
  if (open.length > 0) {
    clauses.push({ installationId: { in: open } });
  }
  for (const link of links) {
    if (link.restricted && link.githubRepoIds.length > 0) {
      clauses.push({
        installationId: link.installationId,
        githubRepoId: { in: link.githubRepoIds },
      });
    }
  }

  return { OR: clauses };
}

export async function buildPullRequestAccessWhere(
  userId: string
): Promise<Prisma.PullRequestWhereInput> {
  const repositoryWhere = await buildRepositoryAccessWhere(userId);
  return { repository: repositoryWhere };
}

export async function buildReviewSessionAccessWhere(
  userId: string
): Promise<Prisma.ReviewSessionWhereInput> {
  const repositoryWhere = await buildRepositoryAccessWhere(userId);
  return { pullRequest: { repository: repositoryWhere } };
}

export async function findAccessibleRepository(
  userId: string,
  repositoryId: string
): Promise<Repository | null> {
  return prisma.repository.findFirst({
    where: { AND: [{ id: repositoryId }, await buildRepositoryAccessWhere(userId)] },
  });
}

export async function findAccessiblePullRequest(
  userId: string,
  pullRequestId: string
): Promise<(PullRequest & { repository: Repository & { installation: Installation | null } }) | null> {
  return prisma.pullRequest.findFirst({
    where: { AND: [{ id: pullRequestId }, await buildPullRequestAccessWhere(userId)] },
    include: { repository: { include: { installation: true } } },
  });
}

export async function findAccessibleReviewSession(
  userId: string,
  sessionId: string
): Promise<
  | (ReviewSession & {
      pullRequest: PullRequest & {
        repository: Repository & { installation: Installation | null };
      };
    })
  | null
> {
  return prisma.reviewSession.findFirst({
    where: { AND: [{ id: sessionId }, await buildReviewSessionAccessWhere(userId)] },
    include: { pullRequest: { include: { repository: { include: { installation: true } } } } },
  });
}

/**
 * Links a user to an installation. With `githubRepoIds` the link is restricted
 * to exactly those repositories; without it the whole installation is visible,
 * which is only correct for the account that owns the installation.
 */
export async function linkUserToInstallation(
  userId: string,
  installationRowId: string,
  githubRepoIds?: bigint[]
): Promise<void> {
  const scope = { restricted: githubRepoIds !== undefined, githubRepoIds: githubRepoIds ?? [] };
  await prisma.userInstallation.upsert({
    where: { userId_installationId: { userId, installationId: installationRowId } },
    update: scope,
    create: { userId, installationId: installationRowId, ...scope },
  });
}
