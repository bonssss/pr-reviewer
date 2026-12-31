import { describe, expect, it } from 'vitest';
import {
  groupByFile,
  parseHunk,
  relativeTime,
  riskBand,
  verdictOf,
  listHash,
  pageNumbers,
  parseList,
} from '../../frontend/js/format.js';
import { pager, pullRequestRows, report, riskTimeline } from '../../frontend/js/views.js';

const pr = (over: Record<string, unknown> = {}) => ({
  id: 'pr1',
  number: 7,
  title: 'Add search',
  author: 'mira',
  state: 'OPEN',
  headBranch: 'feat',
  baseBranch: 'main',
  htmlUrl: 'https://github.com/acme/api/pull/7',
  repository: { id: 'r1', fullName: 'acme/api' },
  reviewSessions: [] as unknown[],
  ...over,
});

const session = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  prId: 'pr1',
  status: 'COMPLETED',
  recommendation: 'COMMENT',
  riskScore: 50,
  totalIssues: 0,
  criticalIssues: 0,
  createdAt: '2026-01-01T00:00:00Z',
  ...over,
});

describe('Dashboard frontend helpers', () => {
  it('maps risk scores to bands and never treats a missing score as low', () => {
    expect([0, 34, 35, 69, 70, 100].map((score) => riskBand(score).id)).toEqual([
      'low', 'low', 'medium', 'medium', 'high', 'high',
    ]);
    expect(riskBand(null).id).toBe('none');
  });

  it('lets status win over the default COMMENT recommendation', () => {
    expect(verdictOf(session({ status: 'FAILED' })).id).toBe('failed');
    expect(verdictOf(session({ status: 'PENDING' })).id).toBe('running');
    expect(verdictOf(session()).id).toBe('comment');
    expect(verdictOf(undefined).id).toBe('none');
  });

  it('formats relative times', () => {
    const now = Date.parse('2026-01-10T12:00:00Z');
    expect(relativeTime('2026-01-10T11:59:50Z', now)).toBe('just now');
    expect(relativeTime('2026-01-10T09:00:00Z', now)).toBe('3 h ago');
    expect(relativeTime('2026-01-09T12:00:00Z', now)).toBe('1 day ago');
    expect(relativeTime('nonsense', now)).toBe('');
  });

  describe('parseHunk', () => {
    it('numbers lines from the header and marks the flagged one', () => {
      const lines = parseHunk('@@ -10,2 +10,3 @@ fn\n a\n-b\n+c\n+d', 12);
      expect(lines.map((line) => [line.type, line.no, line.target])).toEqual([
        ['hunk', null, false],
        ['ctx', 10, false],
        ['del', 11, false],
        ['add', 11, false],
        ['add', 12, true],
      ]);
    });

    it('marks removed lines for LEFT side findings', () => {
      const lines = parseHunk('@@ -10,2 +10,2 @@\n a\n-b\n+c', 11, 'LEFT');
      expect(lines.filter((line) => line.target).map((line) => line.type)).toEqual(['del']);
    });

    it('does not invent numbers when a multi-line hunk has no header', () => {
      expect(parseHunk('+a\n+b', 5).every((line) => line.no === null && !line.target)).toBe(true);
      expect(parseHunk('+a', 5)[0]).toMatchObject({ no: 5, target: true });
      expect(parseHunk(null, 5)).toEqual([]);
    });
  });

  it('orders files and findings by worst severity', () => {
    const groups = groupByFile([
      { filePath: 'a.ts', severity: 'LOW', lineNumber: 1 },
      { filePath: 'b.ts', severity: 'MEDIUM', lineNumber: 9 },
      { filePath: 'b.ts', severity: 'CRITICAL', lineNumber: 20 },
    ]);
    expect(groups.map((group) => group.path)).toEqual(['b.ts', 'a.ts']);
    expect(groups[0].items[0].severity).toBe('CRITICAL');
  });

  it('keeps filters and page in the address', () => {
    const list = { q: 'a & b', verdict: 'changes', state: '', repo: '', sort: 'risk', page: 3 };
    const hash = listHash('pull-requests', list);
    expect(hash).toBe('#pull-requests?q=a+%26+b&verdict=changes&sort=risk&page=3');
    expect(parseList(hash.split('?')[1])).toEqual(list);
    expect(listHash('repositories', parseList('page=1'))).toBe('#repositories');
    for (const page of ['0', '-2', 'x', '']) expect(parseList(`page=${page}`).page).toBe(1);
  });

  it('offers first, last and nearby pages', () => {
    expect(pageNumbers(1, 3)).toEqual([1, 2, 3]);
    expect(pageNumbers(1, 9)).toEqual([1, 2, null, 9]);
    expect(pageNumbers(5, 9)).toEqual([1, null, 4, 5, 6, null, 9]);
    expect(pageNumbers(4, 9)).toEqual([1, 2, 3, 4, 5, null, 9]);
  });

  it('renders a pager only when there is more than one page', () => {
    expect(pager('pull-requests', parseList(), 25, 25)).toBe('');
    const html = pager('pull-requests', parseList('q="><img>&page=2'), 60, 25);
    expect(html).toContain('26–50 of 60');
    expect(html).toContain('aria-current="page"');
    expect(html).not.toContain('<img');
  });

  it('names the files that were not reviewed instead of calling the pull request ready', () => {
    const page = (rawAiResponse: unknown) =>
      report(session({ status: 'COMPLETED', recommendation: 'APPROVE', rawAiResponse, pullRequest: pr(), comments: [] }), [], 'ALL');
    const html = page({ unreviewedFiles: [{ path: 'src/<b>.ts', reason: 'did not fit' }], filesBeyondLimit: 3 });
    expect(html).toContain('Not reviewed (4)');
    expect(html).toContain('src/&lt;b&gt;.ts');
    expect(html).toContain('Only partly reviewed');
    expect(html).not.toContain('Ready to approve');
    expect(page({})).toContain('Ready to approve');
    expect(page({})).not.toContain('Not reviewed');
  });

  it('folds away older runs of a pull request', () => {
    const runs = Array.from({ length: 9 }, (_, i) => session({ id: `run-${i}` }));
    const page = (id: string) => report(session({ id, pullRequest: pr(), comments: [] }), runs, 'ALL');
    expect(page('run-0')).toContain('<details><summary>3 older');
    expect(page('run-8')).toContain('<details open>');
  });
});

describe('Dashboard frontend rendering is injection safe', () => {
  const evil = '"><img src=x onerror=alert(1)>';

  it('escapes pull request fields and drops unsafe links', () => {
    const prs = [pr({ title: evil, author: evil, headBranch: evil, htmlUrl: 'javascript:alert(1)', reviewSessions: [session()] })];
    const html = pullRequestRows(prs) + riskTimeline(prs);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('javascript:');
  });

  it('escapes every AI-written field in a report', () => {
    const evil = '`"><img src=x onerror=alert(1)>`';
    const html = report(
      session({
        summary: evil,
        commitSha: evil,
        aiModel: evil,
        pullRequest: pr({ title: evil }),
        comments: [
          { filePath: evil, lineNumber: 1, severity: evil, category: evil, title: evil, message: evil, suggestion: evil, diffHunk: `+${evil}` },
        ],
      }),
      [],
      'ALL'
    );
    expect(html).not.toContain('<img');
    expect(html).toContain('<code>&quot;&gt;&lt;img');
  });
});
