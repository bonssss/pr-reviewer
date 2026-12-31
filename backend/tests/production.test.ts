import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { serializeError } from '../src/config/logger.js';
import { prisma } from '../src/db/prisma.js';
import { AIService } from '../src/modules/ai/ai.service.js';
import { buildRepositoryAccessWhere, linkUserToInstallation } from '../src/modules/auth/access.js';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { GitHubService } from '../src/modules/github/github.service.js';
import { encryptSecret } from '../src/utils/crypto.js';
import { DiffParser } from '../src/utils/diff.parser.js';
import { ReviewWorker } from '../src/workers/review.worker.js';

const INSTALL = 880001n;
const REPO_A = 880011n;
const REPO_B = 880012n;
const app = createApp();

let userId = '';
let installationRowId = '';
let prId = '';
let token = '';

const visibleRepos = async () =>
  (
    await prisma.repository.findMany({
      where: await buildRepositoryAccessWhere(userId),
      select: { githubRepoId: true },
      orderBy: { githubRepoId: 'asc' },
    })
  ).map((repo) => repo.githubRepoId);

async function cleanup() {
  await prisma.repository.deleteMany({ where: { githubRepoId: { in: [REPO_A, REPO_B] } } });
  await prisma.user.deleteMany({ where: { githubId: 'production-test' } });
  await prisma.installation.deleteMany({ where: { installationId: INSTALL } });
}

beforeAll(async () => {
  await cleanup();
  const user = await prisma.user.create({
    data: { githubId: 'production-test', username: 'prod-member', accessToken: encryptSecret('test-token') },
  });
  const installation = await prisma.installation.create({
    data: { installationId: INSTALL, accountName: 'prod-org', accountType: 'ORGANIZATION' },
  });
  userId = user.id;
  installationRowId = installation.id;
  token = AuthService.signToken({ userId, githubId: user.githubId, username: user.username });

  for (const [githubRepoId, name] of [[REPO_A, 'open'], [REPO_B, 'secret']] as const) {
    const repo = await prisma.repository.create({
      data: { githubRepoId, name, fullName: `prod-org/${name}`, owner: 'prod-org', installationId: installation.id },
    });
    if (name === 'open') {
      const pr = await prisma.pullRequest.create({
        data: {
          githubPrId: 880021n, number: 1, title: 'T', baseBranch: 'main', headBranch: 'f', headSha: 'abc',
          author: 'x', htmlUrl: 'https://github.com/prod-org/open/pull/1', repoId: repo.id,
        },
      });
      prId = pr.id;
    }
  }
});

afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/** Stubs GitHub's user endpoints. */
function stubGitHub(repoIds: bigint[], status = 200) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const body = url.includes('/repositories')
      ? { repositories: repoIds.map((id) => ({ id: Number(id) })) }
      : { installations: repoIds.length ? [{ id: Number(INSTALL), account: { login: 'prod-org', type: 'Organization' } }] : [] };
    return new Response(JSON.stringify(body), { status });
  }));
}

describe('Repository access follows GitHub', () => {
  it('hides installation repositories the user cannot open', async () => {
    stubGitHub([REPO_A]);
    await AuthService.provisionUserAccess(userId, 'prod-member', 'test-token');
    expect(await visibleRepos()).toEqual([REPO_A]);
  });

  it('keeps existing access when GitHub is failing', async () => {
    stubGitHub([], 503);
    const result = await AuthService.provisionUserAccess(userId, 'prod-member', 'test-token');
    expect(result.authorized).toBe(true);
    expect(await visibleRepos()).toEqual([REPO_A]);
  });

  it('withdraws access GitHub no longer reports, and refresh restores it', async () => {
    stubGitHub([]);
    await AuthService.provisionUserAccess(userId, 'prod-member', 'test-token');
    expect(await visibleRepos()).toEqual([]);

    stubGitHub([REPO_A, REPO_B]);
    const res = await request(app).post('/api/repositories/refresh').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(await visibleRepos()).toEqual([REPO_A, REPO_B]);
  });

  it('asks the user to reconnect when GitHub rejects the stored token', async () => {
    stubGitHub([], 401);
    const res = await request(app).post('/api/repositories/refresh').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('connect GitHub again');
  });
});

describe('Review queue survives restarts', () => {
  const create = (data: object) =>
    prisma.reviewSession.create({ data: { prId, commitSha: 'abc', status: 'PENDING', ...data } });

  it('re-queues pending sessions the previous process never ran', async () => {
    const session = await create({});
    const enqueue = vi.spyOn(ReviewWorker.getInstance(), 'enqueue').mockReturnValue(true);
    await ReviewWorker.getInstance().recoverStaleSessions();
    expect(enqueue.mock.calls.map(([job]) => job.reviewSessionId)).toContain(session.id);
    enqueue.mockRestore();
    await prisma.reviewSession.delete({ where: { id: session.id } });
  });

  it('fails an interrupted session with no attempts left instead of blocking the commit', async () => {
    const session = await create({
      status: 'IN_PROGRESS',
      attempts: env.WORKER_MAX_ATTEMPTS,
      updatedAt: new Date(Date.now() - env.WORKER_STALE_MS - 1000),
    });
    await ReviewWorker.getInstance().recoverStaleSessions();
    const after = await prisma.reviewSession.findUnique({ where: { id: session.id } });
    expect(after?.status).toBe('FAILED');
  });
});

describe('GitHub integration safety', () => {
  it('detaches repositories removed from the installation', async () => {
    await linkUserToInstallation(userId, installationRowId, [REPO_A, REPO_B]);
    const body = JSON.stringify({
      action: 'removed',
      installation: { id: Number(INSTALL) },
      repositories_removed: [{ id: Number(REPO_B), name: 'secret', full_name: 'prod-org/secret' }],
    });
    const signature = crypto.createHmac('sha256', env.GITHUB_WEBHOOK_SECRET).update(body).digest('hex');
    const res = await request(app)
      .post('/api/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'installation_repositories')
      .set('X-Hub-Signature-256', `sha256=${signature}`)
      .send(body);
    expect(res.status).toBe(200);
    expect(await visibleRepos()).toEqual([REPO_A]);
  });

  it('never retries a write that may already have reached GitHub', async () => {
    const withRetry = (GitHubService as unknown as {
      withRetry: (operation: () => Promise<unknown>, label: string, isWrite?: boolean) => Promise<unknown>;
    }).withRetry.bind(GitHubService);
    const write = vi.fn().mockRejectedValue(Object.assign(new Error('bad gateway'), { status: 502 }));
    await expect(withRetry(write, 'write', true)).rejects.toThrow('bad gateway');
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('rejects cookie-authenticated changes from another origin', async () => {
    const res = await request(app)
      .post(`/api/reviews/pr/${prId}/rerun`)
      .set('Cookie', `token=${token}`)
      .set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
  });
});

describe('Pull request sync', () => {
  const ghPr = (id: number, number: number, over: object = {}) => ({
    id, number, title: `PR ${number}`, state: 'open', merged: false,
    html_url: `https://github.com/prod-org/open/pull/${number}`, diff_url: 'https://github.com/d',
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
    user: { login: 'x' }, base: { ref: 'main' }, head: { ref: 'f', sha: 'abc' }, ...over,
  });

  function stubOctokit(list: () => Promise<unknown>) {
    const get = vi.fn(async () => ({ data: ghPr(880021, 1, { state: 'closed', merged: true }) }));
    vi.spyOn(GitHubService, 'isConfigured').mockReturnValue(true);
    vi.spyOn(GitHubService, 'syncInstallationRepositories').mockResolvedValue({} as never);
    vi.spyOn(GitHubService, 'getInstallationOctokit').mockReturnValue({ pulls: { list, get } } as never);
  }
  const refresh = () =>
    request(app).post('/api/repositories/refresh').set('Authorization', `Bearer ${token}`);

  afterEach(() => vi.restoreAllMocks());

  it('imports open pull requests and corrects merged ones without starting a review', async () => {
    stubGitHub([REPO_A]);
    stubOctokit(async () => ({ data: [ghPr(880022, 2, { user: null })] }));
    const enqueue = vi.spyOn(ReviewWorker.getInstance(), 'enqueue');
    const where = { pullRequest: { repository: { githubRepoId: REPO_A } } };
    const before = await prisma.reviewSession.count({ where });

    const res = await refresh();
    expect(res.status).toBe(200);
    expect(res.body.failed).toEqual([]);

    const prs = await prisma.pullRequest.findMany({
      where: { repository: { githubRepoId: REPO_A } },
      orderBy: { number: 'asc' },
    });
    expect(prs.map((pr) => [pr.number, pr.state, pr.author])).toEqual([
      [1, 'MERGED', 'x'],
      [2, 'OPEN', 'ghost'],
    ]);
    expect(prs[1]!.updatedAt.toISOString()).toBe('2026-01-02T00:00:00.000Z');
    expect(enqueue).not.toHaveBeenCalled();
    expect(await prisma.reviewSession.count({ where })).toBe(before);
  });

  it('is safe to repeat', async () => {
    stubGitHub([REPO_A]);
    stubOctokit(async () => ({ data: [ghPr(880022, 2)] }));
    await refresh();
    expect(await prisma.pullRequest.count({ where: { repository: { githubRepoId: REPO_A } } })).toBe(2);
  });

  it('names repositories it could not read and leaves their records alone', async () => {
    stubGitHub([REPO_A]);
    stubOctokit(async () => {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    });
    const res = await refresh();
    expect(res.status).toBe(200);
    expect(res.body.failed).toEqual(['prod-org/open']);
    const pr = await prisma.pullRequest.findUnique({ where: { githubPrId: 880022n } });
    expect(pr?.state).toBe('OPEN');
  });
});

describe('AI answers', () => {
  const issue = { filePath: 'a.ts', lineNumber: 1, severity: 'LOW', category: 'BUG', title: 'Title', message: 'Long enough message' };
  const answer = (issues: unknown[]) =>
    JSON.stringify({ summary: 'A summary of the change', riskScore: 10, recommendation: 'COMMENT', issues });

  it('accepts fenced JSON and drops only malformed findings', () => {
    const result = AIService.parseModelOutput('```json\n' + answer([issue, { ...issue, severity: 'HUGE' }]) + '\n```');
    expect(result.issues).toHaveLength(1);
  });

  it('does not report a clean review when every finding is unreadable', () => {
    expect(() => AIService.parseModelOutput(answer([{ bad: true }]))).toThrow('schema validation');
    expect(() => AIService.parseModelOutput('Sorry, no')).toThrow('valid JSON');
  });

  it('quotes the real diff around a finding', () => {
    const patch = '@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d\n e\n@@ -20,2 +21,2 @@\n x\n+y';
    expect(DiffParser.extractContext(patch, 3, 'RIGHT', 1)).toBe('@@ -3,1 +2,3 @@\n+c\n+d\n e');
    expect(DiffParser.extractContext(patch, 2, 'LEFT', 1)).toBe('@@ -1,2 +1,2 @@\n a\n-b\n+c');
    expect(DiffParser.extractContext(patch, 500)).toBeNull();
  });
});

describe('Error logging', () => {
  it('keeps the message and status but never the request', () => {
    const error = Object.assign(new Error('boom'), {
      status: 502,
      request: { headers: { authorization: 'Bearer secret-value' } },
    });
    const logged = JSON.stringify(serializeError(error));
    expect(logged).toContain('boom');
    expect(logged).toContain('502');
    expect(logged).not.toContain('secret-value');
  });
});
