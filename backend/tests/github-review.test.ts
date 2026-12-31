import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db/prisma.js';
import { AIService } from '../src/modules/ai/ai.service.js';
import { GitHubService } from '../src/modules/github/github.service.js';
import { ReviewPublisherService } from '../src/modules/reviews/review-publisher.service.js';
import { WALKTHROUGH_MARKER } from '../src/modules/reviews/review-markdown.js';
import { DiffParser } from '../src/utils/diff.parser.js';

const INSTALL = 870001n;
const PATCH = [
  '@@ -1,3 +1,6 @@',
  ' function find(term) {',
  '-  return byEmail(term);',
  '+  const sql = "select " + term;',
  '+  return db.query(',
  '+    sql',
  '+  );',
  ' }',
].join('\n');
const target = { repoFullName: 'gh-review/app', pullNumber: 1, commitSha: 'c0ffee1234', installationId: INSTALL };

let prId = '';

async function cleanup() {
  await prisma.repository.deleteMany({ where: { githubRepoId: 870011n } });
  await prisma.installation.deleteMany({ where: { installationId: INSTALL } });
}

beforeAll(async () => {
  await cleanup();
  const installation = await prisma.installation.create({
    data: { installationId: INSTALL, accountName: 'gh-review', accountType: 'USER' },
  });
  const repo = await prisma.repository.create({
    data: { githubRepoId: 870011n, name: 'app', fullName: 'gh-review/app', owner: 'gh-review', installationId: installation.id },
  });
  const pr = await prisma.pullRequest.create({
    data: {
      githubPrId: 870021n, number: 1, title: 'T', baseBranch: 'main', headBranch: 'f', headSha: target.commitSha,
      author: 'x', htmlUrl: 'https://github.com/gh-review/app/pull/1', repoId: repo.id,
    },
  });
  prId = pr.id;
});
afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
});

/** An in-memory pull request that behaves like GitHub's comment API. */
function fakeGitHub(overrides: Record<string, unknown> = {}) {
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [
    { id: 1, body: `${WALKTHROUGH_MARKER} pasted by a stranger`, user: { login: 'stranger' } },
  ];
  const api = {
    createReview: vi.fn(async (_: any) => ({ data: { id: 501 } })),
    dismissReview: vi.fn(async (_: any) => ({ data: {} })),
    createComment: vi.fn(async ({ body }: any) => {
      comments.push({ id: comments.length + 1, body, user: { login: 'my-reviewer[bot]' } });
      return { data: { id: comments.length } };
    }),
    updateComment: vi.fn(async ({ comment_id, body }: any) => {
      comments.find((comment) => comment.id === comment_id)!.body = body;
      return { data: {} };
    }),
    ...overrides,
  };
  vi.spyOn(GitHubService, 'isConfigured').mockReturnValue(true);
  vi.spyOn(GitHubService, 'getAppOctokit').mockReturnValue({
    apps: { getAuthenticated: async () => ({ data: { slug: 'my-reviewer', html_url: 'https://github.com/apps/my-reviewer' } }) },
  } as never);
  vi.spyOn(GitHubService, 'getInstallationOctokit').mockReturnValue({
    pulls: {
      listFiles: async () => ({ data: [{ filename: 'src/a.ts', status: 'modified', patch: PATCH }] }),
      listReviewComments: async () => ({ data: [] }),
      createReview: api.createReview,
      dismissReview: api.dismissReview,
    },
    issues: { listComments: async () => ({ data: comments }), createComment: api.createComment, updateComment: api.updateComment },
  } as never);
  return { ...api, comments, own: () => comments.filter((comment) => comment.user.login === 'my-reviewer[bot]') };
}

const finding = {
  filePath: 'src/a.ts', lineNumber: 2, side: 'RIGHT', severity: 'HIGH' as const, category: 'SECURITY' as const,
  title: 'Query is built from input', message: 'Bind the term as a parameter.',
};

async function session(
  findings: Array<typeof finding & { suggestion?: string; originalCode?: string }>,
  recommendation: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
  commitSha = target.commitSha
) {
  return prisma.reviewSession.create({
    data: {
      prId, commitSha, status: 'COMPLETED', summary: 'Replaces the lookup with a query.', riskScore: 72,
      recommendation, totalIssues: findings.length, aiModel: 'test-model',
      rawAiResponse: { issues: findings, walkthrough: [{ files: ['src/a.ts'], change: 'Searches by term.' }] },
      comments: { create: findings.map(({ originalCode: _, ...rest }) => rest) },
    },
  });
}

describe('Reviews on GitHub', () => {
  beforeEach(() => {
    ReviewPublisherService.liveInTests = true;
  });
  afterEach(async () => {
    ReviewPublisherService.liveInTests = false;
    vi.restoreAllMocks();
    await prisma.reviewSession.deleteMany({ where: { prId } });
  });

  it('turns the "reviewing" comment into the walkthrough and posts a committable fix', async () => {
    const github = fakeGitHub();
    await ReviewPublisherService.announceStart(target);
    expect(github.own()).toHaveLength(1);
    expect(github.own()[0]!.body).toContain('Reviewing commit `c0ffee1`');

    const { id } = await session(
      [{ ...finding, originalCode: '  return db.query(\n    sql\n  );', suggestion: '  return db.query(sql, [term]);' }],
      'REQUEST_CHANGES'
    );
    const result = await ReviewPublisherService.publishReviewToGitHub(id);

    expect(result).toMatchObject({ published: true, publishedCommentsCount: 1, githubReviewId: 501 });
    expect(github.own()).toHaveLength(1);
    expect(github.own()[0]!.body).toContain('Searches by term.');
    expect(github.own()[0]!.body).not.toContain('Reviewing commit');
    // Somebody else's comment with the same marker is never touched.
    expect(github.comments[0]!.body).toContain('pasted by a stranger');

    const review = github.createReview.mock.calls[0]![0];
    expect(review.event).toBe('REQUEST_CHANGES');
    expect(review.comments).toEqual([
      expect.objectContaining({ path: 'src/a.ts', start_line: 3, start_side: 'RIGHT', line: 5, side: 'RIGHT' }),
    ]);
    expect(review.comments[0].body).toContain('```suggestion\n  return db.query(sql, [term]);\n```');
  });

  it('posts no empty review when nothing was found, and withdraws the old change request', async () => {
    const github = fakeGitHub();
    await ReviewPublisherService.publishReviewToGitHub((await session([finding], 'REQUEST_CHANGES', 'old1')).id);
    github.createReview.mockClear();

    const result = await ReviewPublisherService.publishReviewToGitHub((await session([], 'APPROVE', 'new2')).id);
    expect(result.published).toBe(true);
    expect(github.createReview).not.toHaveBeenCalled();
    expect(github.dismissReview).toHaveBeenCalledWith(expect.objectContaining({ review_id: 501 }));
    expect(github.own()).toHaveLength(1);
    expect(github.own()[0]!.body).toContain('No problems found.');
  });

  it('refreshes the walkthrough but repeats no inline comments for the same commit', async () => {
    const github = fakeGitHub();
    await ReviewPublisherService.publishReviewToGitHub((await session([finding], 'COMMENT')).id);
    await ReviewPublisherService.announceStart(target);
    const again = await ReviewPublisherService.publishReviewToGitHub((await session([finding], 'COMMENT')).id);
    expect(again.published).toBe(false);
    expect(github.createReview).toHaveBeenCalledTimes(1);
    expect(github.own()[0]!.body).not.toContain('Reviewing commit');
  });

  it('shows findings in the walkthrough when GitHub rejects the inline positions', async () => {
    const github = fakeGitHub({
      createReview: vi.fn(async () => {
        throw Object.assign(new Error('line must be part of the diff'), { status: 422 });
      }),
    });
    const result = await ReviewPublisherService.publishReviewToGitHub((await session([finding], 'COMMENT')).id);
    expect(result).toMatchObject({ published: true, publishedCommentsCount: 0 });
    expect(github.own()[0]!.body).toContain('Bind the term as a parameter.');
  });

  it('keeps the previous walkthrough under a failure notice, and never starts a comment for one', async () => {
    const github = fakeGitHub();
    await ReviewPublisherService.announceFailure(target);
    expect(github.own()).toHaveLength(0);

    await ReviewPublisherService.publishReviewToGitHub((await session([], 'APPROVE')).id);
    await ReviewPublisherService.announceStart(target);
    await ReviewPublisherService.announceFailure(target);
    const body = github.own()[0]!.body;
    expect(body).toContain('could not be completed');
    expect(body).not.toContain('Reviewing commit');
    expect(body).toContain('Searches by term.');
  });
});

describe('Committable fixes', () => {
  const locate = (original: string | null, fix: string, line = 2) =>
    DiffParser.locateReplacement(PATCH, line, original, fix);

  it('finds the quoted lines even when the line number or indentation is off', () => {
    expect(locate('const sql = "select " + term;', 'const sql = "select ?";', 40)).toEqual({
      startLine: 2, endLine: 2, code: '  const sql = "select ?";',
    });
    expect(locate('return db.query(\n  sql\n);', 'return run(\n  sql\n);')).toEqual({
      startLine: 3, endLine: 5, code: '  return run(\n    sql\n  );',
    });
  });

  it('refuses a fix that would leave a neighbouring statement in the file twice', () => {
    expect(locate('  const sql = "select " + term;', '  const sql = "select ?";\n  return db.query(sql, [term]);')).toBeNull();
  });

  it('refuses anything that is not an exact quote of changed code', () => {
    expect(locate('const sql = "select" + term;', 'x')).toBeNull(); // misquoted
    expect(locate('  return byEmail(term);', 'x')).toBeNull(); // deleted line
    expect(locate('function find(term) {', 'x')).toBeNull(); // unchanged line
    expect(locate(null, 'x')).toBeNull();
    expect(locate('    sql', '    sql')).toBeNull(); // changes nothing
  });
});

describe('Walkthrough answers', () => {
  it('accepts a walkthrough and ignores a malformed one', () => {
    const base = { summary: 'A summary of the change', riskScore: 5, recommendation: 'APPROVE', issues: [] };
    const parse = (walkthrough: unknown) => AIService.parseModelOutput(JSON.stringify({ ...base, walkthrough })).walkthrough;
    expect(parse([{ files: ['a.ts'], change: 'Adds a.' }])).toHaveLength(1);
    expect(parse('nope')).toEqual([]);
    expect(AIService.parseModelOutput(JSON.stringify(base)).walkthrough).toEqual([]);
  });
});
