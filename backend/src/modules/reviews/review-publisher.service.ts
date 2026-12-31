import { prisma } from '../../db/prisma.js';
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { GitHubService } from '../github/github.service.js';
import { DiffParser } from '../../utils/diff.parser.js';
import { StoredReviewOutput } from '../ai/ai.types.js';
import {
  WALKTHROUGH_MARKER,
  failedStatus,
  formatInlineComment,
  formatReviewBody,
  formatWalkthrough,
  reviewingStatus,
  withStatus,
} from './review-markdown.js';

export interface ReviewTarget {
  repoFullName: string;
  pullNumber: number;
  commitSha: string;
  installationId: number | bigint;
}

export interface InlineCommentPayload {
  path: string;
  line: number;
  side: 'RIGHT' | 'LEFT';
  start_line?: number;
  start_side?: 'RIGHT' | 'LEFT';
  body: string;
}

export interface PublishResult {
  published: boolean;
  publishedCommentsCount: number;
  githubReviewId?: number;
  /** True when no real GitHub App credentials were available (dev/test). */
  simulated?: boolean;
  /** Explanation when `published` is false. */
  reason?: string;
}

export interface PublishOptions {
  /**
   * Post inline comments even when another session already did for the same
   * commit. Off by default, because it only adds duplicate noise.
   */
  force?: boolean;
}

export class ReviewPublisherService {
  /** Tests that stub GitHubService set this to exercise the live path. */
  public static liveInTests = false;

  /**
   * Shows on the pull request that a review is running. Best effort: a missing
   * status must never stop the review itself.
   */
  public static async announceStart(target: ReviewTarget): Promise<void> {
    await this.setStatus(target, (body) => withStatus(body, reviewingStatus(target.commitSha)));
  }

  /** Replaces the running status; writes nothing when there is no comment. */
  public static async announceFailure(target: ReviewTarget): Promise<void> {
    await this.setStatus(target, (body) =>
      body === null ? null : withStatus(body, failedStatus(target.commitSha))
    );
  }

  private static async setStatus(
    target: ReviewTarget,
    render: (body: string | null) => string | null
  ): Promise<void> {
    if (process.env.VITEST && !this.liveInTests) return;
    if (!GitHubService.isConfigured()) return;
    const [owner, repo] = target.repoFullName.split('/');
    if (!owner || !repo) return;
    try {
      await GitHubService.upsertMarkedComment(
        owner, repo, target.pullNumber, target.installationId, WALKTHROUGH_MARKER, render
      );
    } catch (error) {
      logger.warn({ error, repo: target.repoFullName, pr: target.pullNumber }, 'Could not update the review status on GitHub');
    }
  }

  /**
   * Publish a review to a GitHub Pull Request: the walkthrough comment is
   * created or edited in place, then findings are posted as inline comments.
   *
   * Idempotent: a session that was already published is not published twice.
   * Comments whose line is not part of the diff (or that already exist on the
   * PR) are skipped, which avoids GitHub's 422 "line must be part of the diff".
   */
  public static async publishReviewToGitHub(
    reviewSessionId: string,
    options: PublishOptions = {}
  ): Promise<PublishResult> {
    const session = await prisma.reviewSession.findUnique({
      where: { id: reviewSessionId },
      include: {
        comments: { orderBy: { createdAt: 'asc' } },
        pullRequest: {
          include: {
            repository: {
              include: { installation: true },
            },
          },
        },
      },
    });

    if (!session) {
      throw new Error(`ReviewSession ${reviewSessionId} not found`);
    }

    if (session.status !== 'COMPLETED') {
      return {
        published: false,
        publishedCommentsCount: 0,
        reason: `Review session is ${session.status}, not COMPLETED`,
      };
    }

    if (session.publishedAt) {
      return {
        published: true,
        publishedCommentsCount: session.comments.filter((comment) => comment.publishedToGithub).length,
        githubReviewId: session.githubReviewId ? Number(session.githubReviewId) : undefined,
        simulated: session.githubReviewId === null,
        reason: 'Review was already published',
      };
    }

    // Re-reviewing an unchanged commit refreshes the walkthrough, but inline
    // comments are posted once per (PR, commit, model) unless forced.
    // Simulated (offline) publications must not block a later live publish.
    const simulated =
      (Boolean(process.env.VITEST) && !this.liveInTests) || !GitHubService.isConfigured();
    let duplicate: PublishResult | null = null;

    if (!options.force && session.commitSha) {
      const previousPublication = await prisma.reviewSession.findFirst({
        where: {
          prId: session.prId,
          commitSha: session.commitSha,
          // A different engine may genuinely produce a different review, so
          // only dedupe when the same model already reviewed this commit.
          aiModel: session.aiModel,
          id: { not: session.id },
          publishedAt: { not: null },
          ...(simulated
            ? { githubReviewId: null }
            : { githubReviewId: { not: null } }),
        },
        orderBy: { publishedAt: 'desc' },
        select: { id: true, githubReviewId: true, publishedAt: true },
      });

      if (previousPublication) {
        logger.info(
          {
            reviewSessionId,
            previousSessionId: previousPublication.id,
            githubReviewId: previousPublication.githubReviewId?.toString(),
            commitSha: session.commitSha,
          },
          'This commit already has a published review; not posting inline comments again'
        );

        duplicate = {
          published: false,
          publishedCommentsCount: 0,
          githubReviewId: previousPublication.githubReviewId
            ? Number(previousPublication.githubReviewId)
            : undefined,
          simulated: previousPublication.githubReviewId === null,
          reason:
            'A review for this commit was already published on GitHub; skipped duplicate. ' +
            'Push new commits or call publish with force=true to publish again.',
        };
        if (simulated) return duplicate;
      }
    }

    const pr = session.pullRequest;
    const repo = pr.repository;
    const installationId = repo.installation?.installationId;

    if (!installationId) {
      logger.warn(
        { reviewSessionId, repoFullName: repo.fullName },
        'No GitHub App installation found for repository; skipping GitHub publishing'
      );
      return {
        published: false,
        publishedCommentsCount: 0,
        reason: 'Repository has no GitHub App installation',
      };
    }

    const [owner, repoName] = repo.fullName.split('/');
    if (!owner || !repoName) {
      throw new Error(`Invalid repository full name: ${repo.fullName}`);
    }

    if (simulated) {
      const commentIds = session.comments.map((comment) => comment.id);

      if (commentIds.length > 0) {
        await prisma.reviewComment.updateMany({
          where: { id: { in: commentIds } },
          data: { publishedToGithub: true },
        });
      }

      await prisma.reviewSession.update({
        where: { id: reviewSessionId },
        data: { publishedAt: new Date(), githubReviewId: null },
      });

      logger.info(
        { reviewSessionId, publishedCommentsCount: commentIds.length },
        'Simulated GitHub review publish (no GitHub App credentials in this environment)'
      );

      return {
        published: true,
        publishedCommentsCount: commentIds.length,
        simulated: true,
      };
    }

    // Validate inline positions against the actual diff (live mode only).
    let validRightLines: Set<string> | null = null;
    let filesInDiff: Set<string> | null = null;
    const patches = new Map<string, string | undefined>();

    try {
      const files = await GitHubService.getPullRequestFiles(
        owner,
        repoName,
        pr.number,
        installationId
      );
      validRightLines = DiffParser.buildValidRightLines(files);
      filesInDiff = new Set(files.map((file) => file.filename));
      for (const file of files) patches.set(file.filename, file.patch);
    } catch (error) {
      logger.warn(
        { error, reviewSessionId },
        'Could not fetch PR diff for comment line validation; falling back to GitHub validation'
      );
    }

    let existingComments: Array<{ path: string; line?: number | null; body: string }> = [];
    if (!duplicate) try {
      existingComments = await GitHubService.listReviewComments(
        owner,
        repoName,
        pr.number,
        installationId
      );
    } catch (error) {
      logger.warn({ error, reviewSessionId }, 'Could not fetch existing PR review comments');
    }

    const inlineComments: InlineCommentPayload[] = [];
    const publishedCommentIds: string[] = [];
    const skippedReasons: string[] = [];
    const unplaced: typeof session.comments = [];
    const answer = (session.rawAiResponse ?? {}) as Partial<StoredReviewOutput>;
    const unreviewedFiles = answer.unreviewedFiles ?? [];
    const filesBeyondLimit = answer.filesBeyondLimit ?? 0;
    const partial = unreviewedFiles.length + filesBeyondLimit > 0;

    for (const comment of session.comments) {
      if (filesInDiff && !filesInDiff.has(comment.filePath)) {
        skippedReasons.push(`${comment.filePath}: file is not part of the diff`);
        unplaced.push(comment);
        continue;
      }

      const side = comment.side === 'LEFT' ? 'LEFT' : 'RIGHT';
      const quoted = answer.issues?.find(
        (issue) =>
          issue.filePath === comment.filePath &&
          issue.lineNumber === comment.lineNumber &&
          issue.title === comment.title
      );
      // Checked against the diff as it is now, not as it was when reviewed.
      const fix =
        side === 'RIGHT'
          ? DiffParser.locateReplacement(
              patches.get(comment.filePath),
              comment.lineNumber,
              quoted?.originalCode,
              comment.suggestion
            )
          : null;

      if (
        !fix &&
        validRightLines &&
        side === 'RIGHT' &&
        !validRightLines.has(`${comment.filePath}:${comment.lineNumber}`)
      ) {
        skippedReasons.push(`${comment.filePath}:${comment.lineNumber}: not an added line`);
        unplaced.push(comment);
        continue;
      }

      const isDuplicate = existingComments.some(
        (existing) =>
          existing.path === comment.filePath &&
          existing.line === (fix?.endLine ?? comment.lineNumber) &&
          existing.body.includes(comment.title)
      );

      if (isDuplicate) {
        skippedReasons.push(`${comment.filePath}:${comment.lineNumber}: already commented`);
        continue;
      }

      inlineComments.push({
        path: comment.filePath,
        line: fix?.endLine ?? comment.lineNumber,
        side,
        ...(fix && fix.startLine < fix.endLine ? { start_line: fix.startLine, start_side: side } : {}),
        body: formatInlineComment(comment, fix?.code),
      });
      publishedCommentIds.push(comment.id);
    }

    if (skippedReasons.length > 0) {
      logger.info({ reviewSessionId, skipped: skippedReasons }, 'Skipped GitHub inline comments');
    }

    const saveWalkthrough = (withDetails: typeof session.comments) =>
      GitHubService.upsertMarkedComment(owner, repoName, pr.number, installationId, WALKTHROUGH_MARKER, () =>
        walkthrough(withDetails)
      );
    const walkthrough = (withDetails: typeof session.comments) =>
      formatWalkthrough({
        repoFullName: repo.fullName,
        commitSha: session.commitSha,
        summary: session.summary || 'Review completed.',
        riskScore: session.riskScore ?? 0,
        recommendation: session.recommendation,
        aiModel: session.aiModel ?? env.OPENAI_MODEL,
        changes: answer.walkthrough ?? [],
        findings: session.comments,
        unplaced: withDetails,
        unreviewedFiles,
        filesBeyondLimit,
        executionTimeMs: session.executionTimeMs,
      });

    // The walkthrough goes first: editing it is repeatable, posting a review is
    // not. If it cannot be saved, the review body carries it instead.
    let walkthroughSaved = true;
    try {
      await saveWalkthrough(unplaced);
    } catch (error) {
      walkthroughSaved = false;
      logger.warn({ error, reviewSessionId }, 'Could not save the walkthrough comment');
    }

    if (duplicate) return duplicate;

    let event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' = 'COMMENT';
    // Never approve code on GitHub that nobody has read.
    if (session.recommendation === 'APPROVE' && env.AUTO_APPROVE_PR && !partial) {
      event = 'APPROVE';
    } else if (session.recommendation === 'REQUEST_CHANGES') {
      event = 'REQUEST_CHANGES';
    }

    let githubReviewId: number | undefined;

    // A clean result is complete with the walkthrough; an empty review on top
    // would only be noise.
    if (inlineComments.length > 0 || event !== 'COMMENT' || !walkthroughSaved) {
      try {
        const review = await GitHubService.createReview(owner, repoName, pr.number, installationId, {
          commitId: session.commitSha,
          event,
          body: walkthroughSaved
            ? formatReviewBody(
                inlineComments.length,
                partial && session.recommendation === 'APPROVE' ? 'COMMENT' : session.recommendation
              )
            : walkthrough(unplaced),
          comments: inlineComments,
        });
        githubReviewId = review.id;
      } catch (error) {
        // 422 usually means the diff moved on and the inline positions were
        // rejected: put the findings into the walkthrough instead. Any other
        // failure (timeout, 5xx) may have reached GitHub, so posting again
        // could duplicate the review.
        if ((error as { status?: number }).status !== 422) {
          logger.error({ error, reviewSessionId }, 'Failed to publish review to GitHub API');
          throw error;
        }
        logger.warn({ error, reviewSessionId }, 'Inline review rejected by GitHub; using the walkthrough comment');
        await saveWalkthrough(session.comments);
        publishedCommentIds.length = 0;
      }
    }

    if (event !== 'REQUEST_CHANGES') {
      await this.withdrawOldChangeRequests(session.id, session.prId, owner, repoName, pr.number, installationId);
    }

    if (publishedCommentIds.length > 0) {
      await prisma.reviewComment.updateMany({
        where: { id: { in: publishedCommentIds } },
        data: { publishedToGithub: true },
      });
    }

    await prisma.reviewSession.update({
      where: { id: reviewSessionId },
      data: {
        publishedAt: new Date(),
        ...(githubReviewId ? { githubReviewId: BigInt(githubReviewId) } : {}),
      },
    });

    logger.info(
      { reviewSessionId, githubReviewId, publishedCommentsCount: publishedCommentIds.length },
      'Published review to GitHub'
    );

    return {
      published: true,
      publishedCommentsCount: publishedCommentIds.length,
      githubReviewId,
      simulated: false,
    };
  }

  /**
   * GitHub keeps "Changes requested" until the same reviewer withdraws it, so
   * without this a fixed pull request would stay blocked by an old review.
   */
  private static async withdrawOldChangeRequests(
    sessionId: string,
    prId: string,
    owner: string,
    repo: string,
    pullNumber: number,
    installationId: number | bigint
  ): Promise<void> {
    const earlier = await prisma.reviewSession.findMany({
      where: { prId, id: { not: sessionId }, publishedAt: { not: null } },
      orderBy: { publishedAt: 'desc' },
      select: { githubReviewId: true, recommendation: true },
      take: 20,
    });

    for (const { githubReviewId, recommendation } of earlier) {
      // Anything older was withdrawn when this one was published.
      if (recommendation !== 'REQUEST_CHANGES') break;
      if (!githubReviewId) continue;
      try {
        await GitHubService.dismissReview(
          owner, repo, pullNumber, installationId, Number(githubReviewId),
          'A newer review no longer requests changes.'
        );
      } catch (error) {
        // Already dismissed (422), or a protected branch does not allow it.
        logger.info({ error, repo: `${owner}/${repo}`, pr: pullNumber }, 'Could not withdraw an earlier change request');
      }
    }
  }
}
