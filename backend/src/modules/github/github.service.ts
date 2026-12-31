import fs from 'fs';
import path from 'path';
import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../db/prisma.js';

export interface GitHubFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

export interface GitHubPullRequestComment {
  id: number;
  path: string;
  line?: number | null;
  body: string;
}

/** The part of GitHub's delivery log needed to spot failures. */
export interface WebhookDeliverySummary {
  /** Text, because GitHub's ids are larger than a JavaScript number can hold exactly. */
  id: string;
  guid: string;
  delivered_at: string;
  status_code: number;
  event: string;
}

/** Reads GitHub's delivery log without rounding its 19-digit ids. */
export function parseWebhookDeliveries(json: string): WebhookDeliverySummary[] {
  return JSON.parse(json.replace(/"id":\s*(\d+)/g, '"id":"$1"'));
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export class GitHubService {
  private static cachedPrivateKey: string | null = null;
  private static cachedApp: { slug: string; htmlUrl: string } | null = null;

  /**
   * Resolves the GitHub App private key from an environment variable or a file.
   * Accepts raw PEM, `\n`-escaped PEM and base64-encoded PEM.
   *
   * In production a missing/invalid key is a fatal configuration error: we must
   * never silently fall back to a dummy key and start sending garbage to GitHub.
   */
  public static getPrivateKey(): string {
    if (this.cachedPrivateKey) {
      return this.cachedPrivateKey;
    }

    const fromEnv = this.normalizePrivateKey(env.GITHUB_PRIVATE_KEY);
    if (fromEnv) {
      this.cachedPrivateKey = fromEnv;
      return fromEnv;
    }

    if (env.GITHUB_PRIVATE_KEY_PATH) {
      for (const candidate of this.privateKeyPathCandidates(env.GITHUB_PRIVATE_KEY_PATH)) {
        if (!fs.existsSync(candidate)) continue;

        const contents = this.normalizePrivateKey(fs.readFileSync(candidate, 'utf8'));
        if (contents) {
          this.cachedPrivateKey = contents;
          return contents;
        }

        logger.warn({ path: candidate }, 'GitHub private key file does not contain a valid PEM key');
      }
    }

    if (env.NODE_ENV === 'production') {
      throw new Error(
        'GitHub App private key is not configured. Set GITHUB_PRIVATE_KEY or GITHUB_PRIVATE_KEY_PATH.'
      );
    }

    logger.warn('No GitHub App private key configured. GitHub API calls are disabled in this environment.');
    return 'DUMMY_KEY';
  }

  /** True only when real GitHub App credentials are available. */
  public static isConfigured(): boolean {
    // Tests must be hermetic: never call the live GitHub API from the suite.
    if (process.env.VITEST) {
      return false;
    }

    if (!env.GITHUB_APP_ID || !env.GITHUB_APP_ID.trim()) {
      return false;
    }

    try {
      const key = this.getPrivateKey();
      return key !== 'DUMMY_KEY' && key.includes('-----BEGIN');
    } catch {
      return false;
    }
  }

  private static normalizePrivateKey(raw: string | undefined): string | null {
    if (!raw || raw.trim().length === 0) return null;

    let candidate = raw.trim();

    if (!candidate.includes('-----BEGIN')) {
      try {
        const decoded = Buffer.from(candidate, 'base64').toString('utf8').trim();
        if (decoded.includes('-----BEGIN')) {
          candidate = decoded;
        }
      } catch {
        return null;
      }
    }

    candidate = candidate.replace(/\\n/g, '\n');

    const isPem =
      candidate.includes('-----BEGIN RSA PRIVATE KEY-----') ||
      candidate.includes('-----BEGIN PRIVATE KEY-----');

    if (!isPem || !candidate.includes('-----END')) {
      return null;
    }

    return candidate.endsWith('\n') ? candidate : `${candidate}\n`;
  }

  private static privateKeyPathCandidates(configuredPath: string): string[] {
    const roots = [
      process.cwd(),
      path.resolve(process.cwd(), 'backend'),
      path.resolve(process.cwd(), '..'),
      path.resolve(__dirname, '../../../..'),
      path.resolve(__dirname, '../../..'),
    ];

    return [...new Set([path.resolve(configuredPath), ...roots.map((root) => path.resolve(root, configuredPath))])];
  }

  /** Page where a user installs this GitHub App; null when it is not configured. */
  public static async getInstallUrl(): Promise<string | null> {
    const app = await this.getApp();
    return app && `${app.htmlUrl}/installations/new`;
  }

  /** Name and page of this GitHub App; null when it is not configured. */
  private static async getApp(): Promise<{ slug: string; htmlUrl: string } | null> {
    if (!this.isConfigured()) return null;
    if (!this.cachedApp) {
      const { data } = await this.withRetry(
        () => this.getAppOctokit().apps.getAuthenticated(),
        'apps.getAuthenticated'
      );
      if (!data?.slug) return null;
      this.cachedApp = { slug: data.slug, htmlUrl: data.html_url };
    }
    return this.cachedApp;
  }

  /** The latest webhook deliveries GitHub attempted for this App. */
  public static async listWebhookDeliveries(): Promise<WebhookDeliverySummary[]> {
    const { data } = await this.withRetry(
      () =>
        this.getAppOctokit().request('GET /app/hook/deliveries', {
          per_page: 100,
          request: { parseSuccessResponseBody: false },
        }),
      'apps.listWebhookDeliveries'
    );
    // Unparsed on request, so this is the response stream, whatever the types say.
    return parseWebhookDeliveries(await new Response(data as unknown as ReadableStream).text());
  }

  /** Asks GitHub to send one delivery again, with its original id. */
  public static async redeliverWebhook(deliveryId: string): Promise<void> {
    await this.withRetry(
      () => this.getAppOctokit().request(`POST /app/hook/deliveries/${deliveryId}/attempts`),
      'apps.redeliverWebhookDelivery',
      true
    );
  }

  /** Authenticate Octokit as the GitHub App itself. */
  public static getAppOctokit(): Octokit {
    const privateKey = this.getPrivateKey();
    const appId = env.GITHUB_APP_ID || '123456';

    return new Octokit({
      authStrategy: createAppAuth,
      auth: {
        appId: Number(appId),
        privateKey,
        clientId: env.GITHUB_CLIENT_ID || undefined,
        clientSecret: env.GITHUB_CLIENT_SECRET || undefined,
      },
      request: { timeout: env.GITHUB_API_TIMEOUT_MS },
      log: {
        debug: (msg: string) => logger.debug(msg),
        info: (msg: string) => logger.info(msg),
        warn: (msg: string) => logger.warn(msg),
        error: (msg: string) => logger.error(msg),
      },
    });
  }

  /** Authenticate Octokit for a specific GitHub App installation. */
  public static getInstallationOctokit(installationId: number | bigint): Octokit {
    const privateKey = this.getPrivateKey();
    const appId = env.GITHUB_APP_ID || '123456';

    return new Octokit({
      authStrategy: createAppAuth,
      auth: {
        appId: Number(appId),
        privateKey,
        installationId: Number(installationId),
        clientId: env.GITHUB_CLIENT_ID || undefined,
        clientSecret: env.GITHUB_CLIENT_SECRET || undefined,
      },
      request: { timeout: env.GITHUB_API_TIMEOUT_MS },
    });
  }

  /** Retries transient GitHub failures with exponential backoff. */
  private static async withRetry<T>(
    operation: () => Promise<T>,
    label: string,
    // A failed write may still have been applied. Only 429 proves it was not.
    isWrite = false
  ): Promise<T> {
    const maxAttempts = 3;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        const status = (error as { status?: number }).status;
        const retryable = isWrite
          ? status === 429
          : status === undefined || RETRYABLE_STATUS.has(status);

        if (!retryable || attempt === maxAttempts) {
          throw error;
        }

        const delay = 500 * 2 ** (attempt - 1);
        logger.warn({ label, attempt, status, delay }, 'Retrying GitHub API request');
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    throw lastError;
  }

  /** Fetch all repositories accessible by an installation and sync them to the DB. */
  public static async syncInstallationRepositories(installationId: number | bigint) {
    const octokit = this.getInstallationOctokit(installationId);
    const repositories: Array<{
      id: number;
      name: string;
      full_name: string;
      private: boolean;
      default_branch: string;
      owner: { login: string; type?: string };
    }> = [];

    let page = 1;
    const perPage = 100;

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { data } = await this.withRetry(
        () =>
          octokit.apps.listReposAccessibleToInstallation({
            per_page: perPage,
            page,
          }),
        'listReposAccessibleToInstallation'
      );

      repositories.push(...data.repositories);

      if (data.repositories.length < perPage || repositories.length >= 1000) {
        break;
      }
      page += 1;
    }

    const installation = await prisma.installation.upsert({
      where: { installationId: BigInt(installationId) },
      update: {},
      create: {
        installationId: BigInt(installationId),
        accountName: repositories[0]?.owner.login ?? 'Unknown',
        accountType: repositories[0]?.owner.type === 'Organization' ? 'ORGANIZATION' : 'USER',
      },
    });

    const syncedRepos = [];

    for (const repo of repositories) {
      const upsertedRepo = await prisma.repository.upsert({
        where: { githubRepoId: BigInt(repo.id) },
        update: {
          name: repo.name,
          fullName: repo.full_name,
          owner: repo.owner.login,
          isPrivate: repo.private,
          defaultBranch: repo.default_branch,
          installationId: installation.id,
          webhookActive: true,
        },
        create: {
          githubRepoId: BigInt(repo.id),
          name: repo.name,
          fullName: repo.full_name,
          owner: repo.owner.login,
          isPrivate: repo.private,
          defaultBranch: repo.default_branch,
          installationId: installation.id,
          webhookActive: true,
        },
      });
      syncedRepos.push(upsertedRepo);
    }

    // Repositories GitHub no longer lists were removed from the installation.
    if (repositories.length < 1000) {
      await prisma.repository.updateMany({
        where: {
          installationId: installation.id,
          githubRepoId: { notIn: repositories.map((repo) => BigInt(repo.id)) },
        },
        data: { webhookActive: false, installationId: null },
      });
    }

    logger.info(
      { installationId: installationId.toString(), count: syncedRepos.length },
      'Successfully synced installation repositories'
    );

    return { installation, repositories: syncedRepos };
  }

  /**
   * Brings one repository's pull requests in line with GitHub: imports open
   * ones and corrects those that were closed or merged while no webhook was
   * received. Only records are written; it never starts a review.
   */
  public static async syncPullRequests(
    repo: { id: string; owner: string; name: string },
    installationId: number | bigint
  ): Promise<void> {
    const octokit = this.getInstallationOctokit(installationId);
    const target = { owner: repo.owner, repo: repo.name };
    const maxPages = 5;
    const openIds: bigint[] = [];

    for (let page = 1; page <= maxPages; page += 1) {
      const { data } = await this.withRetry(
        () => octokit.pulls.list({ ...target, state: 'open', per_page: 100, page }),
        'pulls.list'
      );
      for (const pr of data) {
        openIds.push(BigInt(pr.id));
        await this.savePullRequest(repo.id, pr, 'OPEN');
      }
      if (data.length < 100) break;
    }

    // Recorded as open, but not in GitHub's open list. The rest of an unusually
    // long backlog is picked up by the next refresh.
    const outdated = await prisma.pullRequest.findMany({
      where: { repoId: repo.id, state: 'OPEN', githubPrId: { notIn: openIds } },
      select: { number: true },
      orderBy: { number: 'desc' },
      take: 50,
    });

    for (const { number } of outdated) {
      const { data: pr } = await this.withRetry(
        () => octokit.pulls.get({ ...target, pull_number: number }),
        'pulls.get'
      );
      await this.savePullRequest(
        repo.id,
        pr,
        pr.state === 'open' ? 'OPEN' : pr.merged ? 'MERGED' : 'CLOSED'
      );
    }
  }

  private static async savePullRequest(
    repoId: string,
    pr: {
      id: number;
      number: number;
      title: string;
      html_url: string;
      diff_url: string;
      created_at: string;
      updated_at: string;
      user: { login: string } | null;
      base: { ref: string };
      head: { ref: string; sha: string };
    },
    state: 'OPEN' | 'CLOSED' | 'MERGED'
  ): Promise<void> {
    const data = {
      repoId,
      number: pr.number,
      title: pr.title,
      state,
      baseBranch: pr.base.ref,
      headBranch: pr.head.ref,
      headSha: pr.head.sha,
      // GitHub returns no user for deleted accounts and shows them as "ghost".
      author: pr.user?.login ?? 'ghost',
      htmlUrl: pr.html_url,
      diffUrl: pr.diff_url,
      // GitHub's own time, so a refresh does not reorder "Recently updated".
      updatedAt: new Date(pr.updated_at),
    };
    await prisma.pullRequest.upsert({
      where: { githubPrId: BigInt(pr.id) },
      update: data,
      create: { ...data, githubPrId: BigInt(pr.id), createdAt: new Date(pr.created_at) },
    });
  }

  public static async getPullRequestDetails(
    owner: string,
    repo: string,
    pullNumber: number,
    installationId: number | bigint
  ) {
    const octokit = this.getInstallationOctokit(installationId);
    const { data } = await this.withRetry(
      () => octokit.pulls.get({ owner, repo, pull_number: pullNumber }),
      'pulls.get'
    );
    return data;
  }

  /**
   * Fetch changed files, paginated and capped by MAX_DIFF_FILES so a hostile or
   * enormous PR can never exhaust memory / OpenAI tokens.
   */
  public static async getPullRequestFiles(
    owner: string,
    repo: string,
    pullNumber: number,
    installationId: number | bigint
  ): Promise<GitHubFile[]> {
    const octokit = this.getInstallationOctokit(installationId);
    const files: GitHubFile[] = [];
    const perPage = Math.min(100, env.MAX_DIFF_FILES);

    let page = 1;
    while (files.length < env.MAX_DIFF_FILES) {
      const { data } = await this.withRetry(
        () =>
          octokit.pulls.listFiles({
            owner,
            repo,
            pull_number: pullNumber,
            per_page: perPage,
            page,
          }),
        'pulls.listFiles'
      );

      files.push(...(data as GitHubFile[]));

      if (data.length < perPage || page >= 30) {
        break;
      }
      page += 1;
    }

    return files.slice(0, env.MAX_DIFF_FILES);
  }

  /** Fetch the raw PR unified diff text. */
  public static async getPullRequestDiff(
    owner: string,
    repo: string,
    pullNumber: number,
    installationId: number | bigint
  ): Promise<string> {
    const octokit = this.getInstallationOctokit(installationId);
    const response = await this.withRetry(
      () =>
        octokit.pulls.get({
          owner,
          repo,
          pull_number: pullNumber,
          headers: { accept: 'application/vnd.github.v3.diff' },
        }),
      'pulls.get(diff)'
    );
    return response.data as unknown as string;
  }

  /** All existing inline review comments (paginated, capped at 500). */
  public static async listReviewComments(
    owner: string,
    repo: string,
    pullNumber: number,
    installationId: number | bigint
  ): Promise<GitHubPullRequestComment[]> {
    const octokit = this.getInstallationOctokit(installationId);
    const comments: GitHubPullRequestComment[] = [];
    const perPage = 100;

    let page = 1;
    while (comments.length < 500) {
      const { data } = await this.withRetry(
        () =>
          octokit.pulls.listReviewComments({
            owner,
            repo,
            pull_number: pullNumber,
            per_page: perPage,
            page,
          }),
        'pulls.listReviewComments'
      );

      comments.push(...(data as unknown as GitHubPullRequestComment[]));

      if (data.length < perPage) {
        break;
      }
      page += 1;
    }

    return comments;
  }

  public static async createReview(
    owner: string,
    repo: string,
    pullNumber: number,
    installationId: number | bigint,
    params: {
      commitId: string;
      event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
      body: string;
      comments?: Array<{
        path: string;
        line: number;
        side: 'RIGHT' | 'LEFT';
        start_line?: number;
        start_side?: 'RIGHT' | 'LEFT';
        body: string;
      }>;
    }
  ): Promise<{ id: number; htmlUrl?: string }> {
    const octokit = this.getInstallationOctokit(installationId);
    const { data } = await this.withRetry(
      () =>
        octokit.pulls.createReview({
          owner,
          repo,
          pull_number: pullNumber,
          commit_id: params.commitId,
          event: params.event,
          body: params.body,
          ...(params.comments && params.comments.length > 0 ? { comments: params.comments } : {}),
        }),
      'pulls.createReview',
      true
    );

    return { id: data.id, htmlUrl: data.html_url };
  }

  /**
   * Creates or edits this app's own marked comment on a pull request. `render`
   * receives the current body (null when there is none) and may return null to
   * leave everything as it is.
   */
  public static async upsertMarkedComment(
    owner: string,
    repo: string,
    issueNumber: number,
    installationId: number | bigint,
    marker: string,
    render: (existingBody: string | null) => string | null
  ): Promise<void> {
    const app = await this.getApp();
    if (!app) throw new Error('GitHub App is not configured');
    const octokit = this.getInstallationOctokit(installationId);
    let existing: { id: number; body?: string } | undefined;

    for (let page = 1; page <= 10 && !existing; page += 1) {
      const { data } = await this.withRetry(
        () => octokit.issues.listComments({ owner, repo, issue_number: issueNumber, per_page: 100, page }),
        'issues.listComments'
      );
      // Anyone can paste the marker, so the author has to be this app.
      existing = data.find(
        (comment) => comment.user?.login === `${app.slug}[bot]` && comment.body?.includes(marker)
      );
      if (data.length < 100) break;
    }

    const body = render(existing?.body ?? null);
    if (body === null) return;

    if (existing) {
      const { id } = existing;
      // Setting the same body twice is harmless, so this may be retried.
      await this.withRetry(
        () => octokit.issues.updateComment({ owner, repo, comment_id: id, body }),
        'issues.updateComment'
      );
    } else {
      await this.createIssueComment(owner, repo, issueNumber, installationId, body);
    }
  }

  /** Withdraws one of this app's own reviews, e.g. an outdated change request. */
  public static async dismissReview(
    owner: string,
    repo: string,
    pullNumber: number,
    installationId: number | bigint,
    reviewId: number,
    message: string
  ): Promise<void> {
    const octokit = this.getInstallationOctokit(installationId);
    await this.withRetry(
      () =>
        octokit.pulls.dismissReview({ owner, repo, pull_number: pullNumber, review_id: reviewId, message }),
      'pulls.dismissReview'
    );
  }

  public static async createIssueComment(
    owner: string,
    repo: string,
    issueNumber: number,
    installationId: number | bigint,
    body: string
  ): Promise<{ id: number; htmlUrl?: string }> {
    const octokit = this.getInstallationOctokit(installationId);
    const { data } = await this.withRetry(
      () =>
        octokit.issues.createComment({
          owner,
          repo,
          issue_number: issueNumber,
          body,
        }),
      'issues.createComment',
      true
    );

    return { id: data.id, htmlUrl: data.html_url };
  }

  /** Whether someone may push to the repository (GitHub reports maintain as write). */
  public static async canWrite(
    owner: string,
    repo: string,
    username: string,
    installationId: number | bigint
  ): Promise<boolean> {
    const octokit = this.getInstallationOctokit(installationId);
    try {
      const { data } = await this.withRetry(
        () => octokit.repos.getCollaboratorPermissionLevel({ owner, repo, username }),
        'repos.getCollaboratorPermissionLevel'
      );
      return data.permission === 'admin' || data.permission === 'write';
    } catch (error) {
      if ((error as { status?: number }).status === 404) return false;
      throw error;
    }
  }

  /** Best effort: a missing reaction must not stop a review. */
  public static async reactToComment(
    owner: string,
    repo: string,
    commentId: number,
    installationId: number | bigint,
    content: 'eyes' | 'confused'
  ): Promise<void> {
    try {
      await this.getInstallationOctokit(installationId).reactions.createForIssueComment({
        owner, repo, comment_id: commentId, content,
      });
    } catch (error) {
      logger.warn({ error, repo: `${owner}/${repo}`, commentId }, 'Could not react to a comment');
    }
  }
}
