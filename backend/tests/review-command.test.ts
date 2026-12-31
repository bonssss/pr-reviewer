import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/db/prisma.js';
import { GitHubService } from '../src/modules/github/github.service.js';
import { isReviewCommand } from '../src/webhooks/webhook.handler.js';
import { WebhookVerifier } from '../src/webhooks/webhook.verifier.js';
import { ReviewWorker } from '../src/workers/review.worker.js';

const REPO = 880011n;
const INSTALL = 880001;
const app = createApp();

/** GitHub as seen by the app: one pull request and one commenter. */
function fakeGitHub({ permission = 'write', pr = {} }: { permission?: string | number; pr?: object } = {}) {
  const react = vi.fn(async (_: any) => ({ data: {} }));
  const getPr = vi.fn(async (_: any) => ({
    data: {
      id: 880021, number: 5, title: 'Add search', state: 'open', draft: false, merged: false,
      html_url: 'https://github.com/cmd/app/pull/5', diff_url: 'https://github.com/cmd/app/pull/5.diff',
      user: { login: 'mira', id: 1 }, base: { ref: 'main', sha: 'b' }, head: { ref: 'f', sha: 'latest' }, ...pr,
    },
  }));
  vi.spyOn(GitHubService, 'getInstallationOctokit').mockReturnValue({
    repos: {
      getCollaboratorPermissionLevel: async () => {
        if (typeof permission === 'number') throw Object.assign(new Error('GitHub'), { status: permission });
        return { data: { permission } };
      },
    },
    pulls: { get: getPr },
    reactions: { createForIssueComment: react },
  } as never);
  return { getPr, reactions: () => react.mock.calls.map(([call]) => call.content), react };
}

function comment(body: string, over: Record<string, unknown> = {}) {
  const payload = JSON.stringify({
    action: 'created',
    issue: { number: 5, pull_request: { url: 'https://api.github.com/repos/cmd/app/pulls/5' } },
    comment: { id: 99, body, user: { login: 'mira', type: 'User' } },
    repository: { id: Number(REPO), name: 'app', full_name: 'cmd/app', owner: { login: 'cmd', id: 2, type: 'User' } },
    installation: { id: INSTALL },
    ...over,
  });
  return request(app)
    .post('/api/webhooks/github')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', WebhookVerifier.computeSignature(payload, env.GITHUB_WEBHOOK_SECRET!))
    .set('X-GitHub-Event', 'issue_comment')
    .send(payload);
}

const sessions = () => prisma.reviewSession.findMany({ where: { pullRequest: { repository: { githubRepoId: REPO } } } });

async function cleanup() {
  await prisma.repository.deleteMany({ where: { githubRepoId: REPO } });
  await prisma.installation.deleteMany({ where: { installationId: BigInt(INSTALL) } });
}

describe('/review in a pull request comment', () => {
  beforeEach(async () => {
    await cleanup();
    // The real worker would change the sessions while the tests look at them.
    vi.spyOn(ReviewWorker.getInstance(), 'enqueue').mockReturnValue(true);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it('recognises only the exact command on the first line', () => {
    for (const body of ['/review', '  /Review  ', '/review\r\nplease', '\n/review']) expect(isReviewCommand(body)).toBe(true);
    for (const body of ['/reviewer', '/review now', 'try /review', '> /review', '`/review`', '', null]) {
      expect(isReviewCommand(body)).toBe(false);
    }
  });

  it('reviews the latest commit of a pull request it has not seen before', async () => {
    const github = fakeGitHub();
    const res = await comment('/review');
    expect(res.status).toBe(202);
    expect(res.body.commitSha).toBe('latest');
    expect(await sessions()).toHaveLength(1);
    expect(github.reactions()).toEqual(['eyes']);
    expect(github.react.mock.calls[0]![0]).toMatchObject({ owner: 'cmd', repo: 'app', comment_id: 99 });
  });

  it('works for drafts, reviewed commits and repositories without automatic reviews', async () => {
    fakeGitHub({ pr: { draft: true } });
    await comment('/review');
    await prisma.reviewSession.updateMany({
      where: { pullRequest: { repository: { githubRepoId: REPO } } },
      data: { status: 'COMPLETED' },
    });
    await prisma.repository.update({ where: { githubRepoId: REPO }, data: { autoReviewEnabled: false } });
    expect((await comment('/review')).status).toBe(202);
    expect(await sessions()).toHaveLength(2);
  });

  it('does not start a second review while one is running', async () => {
    const github = fakeGitHub();
    await comment('/review');
    expect((await comment('/review')).body.message).toContain('already queued');
    expect(await sessions()).toHaveLength(1);
    expect(ReviewWorker.getInstance().enqueue).toHaveBeenCalledTimes(1);
    expect(github.reactions()).toEqual(['eyes', 'eyes']);
  });

  it.each(['read', 'none', 404])('refuses people without write access (%s)', async (permission) => {
    const github = fakeGitHub({ permission });
    expect((await comment('/review')).status).toBe(200);
    expect(github.getPr).not.toHaveBeenCalled();
    expect(github.reactions()).toEqual(['confused']);
    expect(await sessions()).toHaveLength(0);
  });

  it('refuses a closed pull request', async () => {
    const github = fakeGitHub({ pr: { state: 'closed', merged: true } });
    expect((await comment('/review')).body.message).toContain('closed');
    expect(github.reactions()).toEqual(['confused']);
    expect(await sessions()).toHaveLength(0);
  });

  it('still reviews when the reaction is not allowed', async () => {
    fakeGitHub().react.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    expect((await comment('/review')).status).toBe(202);
  });

  it('ignores other comments, bots, edits and plain issues without calling GitHub', async () => {
    fakeGitHub();
    const ignored = [
      await comment('Looks good'),
      await comment('/review', { action: 'edited' }),
      await comment('/review', { issue: { number: 5 } }),
      await comment('/review', { comment: { id: 99, body: '/review', user: { login: 'x[bot]', type: 'Bot' } } }),
    ];
    for (const res of ignored) expect(res.status).toBe(200);
    expect(GitHubService.getInstallationOctokit).not.toHaveBeenCalled();
    expect(await sessions()).toHaveLength(0);
  });
});
