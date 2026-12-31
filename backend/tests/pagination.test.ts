import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/db/prisma.js';
import { AuthService } from '../src/modules/auth/auth.service.js';

const app = createApp();
const USERS = ['paging-owner', 'paging-stranger'];
let token = '';
let mainRepo = '';

const get = async (path: string) => {
  const res = await request(app).get(path).set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return res.body;
};
const numbers = (body: { pullRequests: Array<{ number: number }> }) => body.pullRequests.map((pr) => pr.number);

async function cleanup() {
  await prisma.repository.deleteMany({ where: { owner: { in: USERS } } });
  await prisma.user.deleteMany({ where: { githubId: { in: USERS } } });
}

/**
 * 260 pull requests in the first repository, more than the old limit of 200.
 * By number: every 10th needs changes, of the rest every 7th failed, every 5th
 * was never reviewed. Number 1 is the oldest, the least recently updated and
 * the riskiest.
 */
beforeAll(async () => {
  await cleanup();
  let nextId = 7_700_000n;
  for (const name of USERS) {
    const user = await prisma.user.create({ data: { githubId: name, username: name } });
    if (name === USERS[0]) token = AuthService.signToken({ userId: user.id, githubId: name, username: name });
    for (let r = 0; r < (name === USERS[0] ? 14 : 1); r += 1) {
      const repoName = `repo-${String(r).padStart(2, '0')}`;
      const repo = await prisma.repository.create({
        data: { githubRepoId: nextId++, name: repoName, fullName: `${name}/${repoName}`, owner: name, ownerUserId: user.id, autoReviewEnabled: r !== 0 },
      });
      if (r > 0) continue;
      if (name === USERS[0]) mainRepo = repo.id;
      const rows = Array.from({ length: 260 }, (_, i) => ({ number: i + 1, id: `${name}-${i + 1}` }));
      await prisma.pullRequest.createMany({
        data: rows.map(({ id, number }) => ({
          id, number, githubPrId: nextId++, repoId: repo.id, title: number === 3 ? 'Give 100% discount_code' : `Change ${number}`,
          state: number % 20 === 0 ? 'MERGED' : 'OPEN', baseBranch: 'main', headBranch: 'f', headSha: 's', author: 'dev', htmlUrl: 'https://github.com/x',
          updatedAt: new Date(Date.UTC(2026, 0, 1, 0, number)),
        })),
      });
      const reviewed = rows.filter(({ number }) => number % 10 === 0 || number % 5 !== 0);
      const session = (prId: string, number: number, minute: number) => ({ prId, commitSha: 's', createdAt: new Date(Date.UTC(2026, 0, 2, 0, minute)), riskScore: Math.max(0, 100 - number) });
      await prisma.reviewSession.createMany({
        data: [
          // An older review that must not count: only the latest one does.
          { ...session(`${name}-1`, 1, 0), status: 'COMPLETED', recommendation: 'REQUEST_CHANGES' },
          ...reviewed.map(({ id, number }) => ({
            ...session(id, number, number),
            status: number % 10 !== 0 && number % 7 === 0 ? ('FAILED' as const) : ('COMPLETED' as const),
            recommendation: number % 10 === 0 ? ('REQUEST_CHANGES' as const) : ('APPROVE' as const),
          })),
        ],
      });
    }
  }
});

afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
});

describe('Pull request list', () => {
  it('reaches every pull request exactly once, page by page', async () => {
    const seen: number[] = [];
    for (let page = 1; page <= 11; page += 1) {
      const body = await get(`/api/dashboard/prs?limit=25&page=${page}`);
      expect(body.total).toBe(260);
      seen.push(...numbers(body));
    }
    expect(seen).toEqual(Array.from({ length: 260 }, (_, i) => 260 - i));
    expect(await get('/api/dashboard/prs?limit=25&page=99')).toMatchObject({ pullRequests: [], total: 260 });
    expect(await get('/api/dashboard/prs?offset=99999999999999999999')).toMatchObject({ pullRequests: [] });
  });

  it('filters by the latest review', async () => {
    const totals = Object.fromEntries(
      await Promise.all(
        ['changes', 'failed', 'none', 'approve', 'comment', 'running'].map(async (verdict) => [verdict, (await get(`/api/dashboard/prs?verdict=${verdict}`)).total])
      )
    );
    // Every pull request has exactly one verdict.
    expect(Object.values(totals).reduce((sum: number, n) => sum + (n as number), 0)).toBe(260);
    expect(totals).toMatchObject({ changes: 26, none: 26, comment: 0, running: 0 });
    expect(numbers(await get('/api/dashboard/prs?verdict=changes&limit=200'))).not.toContain(1);
  });

  it('combines filters, sorts by risk and ignores unknown values', async () => {
    expect((await get('/api/dashboard/prs?verdict=changes&state=OPEN')).total).toBe(13);
    expect(numbers(await get('/api/dashboard/prs?sort=risk&limit=3'))).toEqual([1, 2, 3]);
    expect((await get(`/api/dashboard/prs?repoId=${mainRepo}`)).total).toBe(260);
    expect((await get("/api/dashboard/prs?verdict=toString&state=x&sort=';--")).total).toBe(260);
  });

  it('searches old pull requests, and treats wildcards as text', async () => {
    expect(numbers(await get('/api/dashboard/prs?search=%232'))).toEqual([2]);
    expect(numbers(await get('/api/dashboard/prs?search=100%25%20DISCOUNT_'))).toEqual([3]);
    expect((await get('/api/dashboard/prs?search=100_')).total).toBe(0);
    expect((await get('/api/dashboard/prs?search=owner/repo-00')).total).toBe(260);
  });

  it('never shows another user’s pull requests', async () => {
    expect((await get('/api/dashboard/prs?search=stranger')).total).toBe(0);
    const other = await prisma.repository.findFirstOrThrow({ where: { owner: USERS[1] } });
    expect((await get(`/api/dashboard/prs?repoId=${other.id}`)).total).toBe(0);
    expect(JSON.stringify(await get('/api/repositories/names'))).not.toContain('stranger');
  });
});

describe('Overview and repositories', () => {
  it('counts over all pull requests, not the first 200', async () => {
    const { stats, highlights } = await get('/api/dashboard/stats');
    expect(stats.totalPullRequests).toBe(260);
    expect(highlights.blocked.total).toBe(13);
    expect(numbers(highlights.blocked)).toEqual([10, 30, 50, 70, 90]);
    expect(highlights.timeline).toHaveLength(40);
    expect(highlights.autoReviewOn).toBe(13);
  });

  it('pages and searches repositories in a stable order', async () => {
    const names = async (query: string) => (await get(`/api/repositories?${query}`)).repositories.map((repo: { name: string }) => repo.name);
    const all = [...(await names('limit=12&page=1')), ...(await names('limit=12&page=2'))];
    expect(all).toEqual(Array.from({ length: 14 }, (_, i) => `repo-${String(i).padStart(2, '0')}`));
    expect(await get('/api/repositories?search=repo-1')).toMatchObject({ total: 4 });
    expect((await get('/api/repositories/names')).repositories).toHaveLength(14);
  });
});
