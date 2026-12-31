/**
 * HTML renderers. They take data and return markup, and never touch the DOM.
 * Every value from the API goes through escapeHtml / sanitizeUrl.
 */
import { escapeHtml as e, sanitizeUrl } from '../sanitize.js';
import { icon } from './icons.js';
import {
  SEVERITIES,
  countBySeverity,
  groupByFile,
  isRunning,
  listHash,
  pageNumbers,
  parseHunk,
  plural,
  relativeTime,
  riskBand,
  verdictOf,
} from './format.js';

const SEVERITY_LABEL = { CRITICAL: 'Critical', HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low' };
const CATEGORY_LABEL = {
  BUG: 'Bug',
  SECURITY: 'Security',
  PERFORMANCE: 'Performance',
  CODE_STYLE: 'Code style',
  TEST_COVERAGE: 'Test coverage',
  BEST_PRACTICE: 'Best practice',
};

/** Escapes first, then turns `code` spans from the AI into <code>. */
const prose = (text) => e(text).replace(/`([^`\n]+)`/g, '<code>$1</code>');

const verdictTag = (session) => {
  const verdict = verdictOf(session);
  return `<span class="verdict" data-verdict="${verdict.id}">${icon(verdict.id)}${verdict.label}</span>`;
};

const severityTag = (severity) =>
  `<span class="severity" data-severity="${e(severity)}">${e(SEVERITY_LABEL[severity] ?? severity)}</span>`;

const riskMeter = (score) => {
  const band = riskBand(score);
  if (band.id === 'none') return '<span class="risk" data-band="none" role="img" aria-label="No risk score">–</span>';
  return `<span class="risk" data-band="${band.id}" style="--v:${Number(score)}" role="img" aria-label="Risk ${e(score)} of 100, ${band.label.toLowerCase()}"><b>${e(score)}</b></span>`;
};

export const emptyState = (title, text) =>
  `<div class="empty"><strong>${e(title)}</strong><p>${e(text)}</p></div>`;

export const noMatches = () =>
  `<div class="empty"><strong>Nothing matches</strong><p>Try a different search, or clear the filters.</p>
   <button class="btn" data-action="clear-filters">Clear filters</button></div>`;

export const errorState = (message) =>
  `<div class="empty" role="alert"><strong>This didn’t load</strong><p>${e(message)}</p>
   <button class="btn" data-action="retry">Try again</button></div>`;

/* ---- Overview ------------------------------------------------------------ */

export function headline(totalPullRequests, blocked) {
  if (!totalPullRequests) return 'Waiting for your first pull request';
  if (!blocked) return 'No open pull request needs changes';
  return `${plural(blocked, 'open pull request')} ${blocked === 1 ? 'needs' : 'need'} changes`;
}

/** What the reviewer is doing right now, and whether it runs by itself. */
export function statusChips(running, repositories, autoReviewOn) {
  const chips = running.pullRequests.map(
    (pr) => `<a href="#review/${e(pr.reviewSessions[0].id)}" data-state="running">Reviewing #${e(pr.number)} now</a>`
  );
  const more = running.total - chips.length;
  if (more > 0) chips.push(`<a href="${listHash('pull-requests', { verdict: 'running' })}" data-state="running">${e(more)} more in progress</a>`);
  if (repositories) {
    chips.push(
      `<a href="#repositories" data-state="${autoReviewOn ? 'on' : 'off'}">${autoReviewOn ? `Automatic reviews on in ${e(autoReviewOn)} of ${e(plural(repositories, 'repository', 'repositories'))}` : 'Automatic reviews are off'}</a>`
    );
  }
  return chips.join('');
}

/** "26–50 of 312" with links to the other pages. Nothing when all fits on one. */
export function pager(view, list, total, size) {
  const pages = Math.ceil(total / size);
  if (pages <= 1) return '';
  const { page } = list;
  const link = (to, label, attributes = '') => `<a href="${e(listHash(view, { ...list, page: to }))}" ${attributes}>${label}</a>`;
  const step = (to, label, name) =>
    to >= 1 && to <= pages ? link(to, label, `class="btn" rel="${name}"`) : `<span class="btn" aria-disabled="true">${label}</span>`;
  const numbers = pageNumbers(page, pages)
    .map((n) => (n === null ? '<span class="gap">…</span>' : link(n, n, `aria-label="Page ${n}"${n === page ? ' aria-current="page"' : ''}`)))
    .join('');
  return `<nav class="pager" aria-label="Pages">
    <p>${(page - 1) * size + 1}–${Math.min(page * size, total)} of ${e(total)}</p>
    <div>${step(page - 1, 'Previous', 'prev')}<span class="pages">${numbers}</span>${step(page + 1, 'Next', 'next')}</div>
  </nav>`;
}

/** One bar per scored pull request, oldest to newest. Each bar opens its report. */
export function riskTimeline(prs) {
  const scored = prs
    .map((pr) => ({ pr, session: pr.reviewSessions?.[0] }))
    .filter(({ session }) => session?.status === 'COMPLETED' && typeof session.riskScore === 'number')
    .sort((a, b) => new Date(a.session.createdAt) - new Date(b.session.createdAt));

  if (scored.length === 0) {
    return '<p class="chart-empty">Each reviewed pull request appears here as a bar, as tall as its risk.</p>';
  }

  const bars = scored
    .map(({ pr, session }, i) => {
      const band = riskBand(session.riskScore);
      return `<li><a href="#review/${e(session.id)}" data-band="${band.id}"
        data-tip="${e(`#${pr.number} ${pr.title}`)}" data-tip-sub="${e(`Risk ${session.riskScore} · ${verdictOf(session).label} · ${relativeTime(session.createdAt)}`)}"
        aria-label="${e(`#${pr.number} ${pr.title}, risk ${session.riskScore} of 100, ${band.label.toLowerCase()}`)}"><i style="height:${Math.max(session.riskScore, 2)}%;--i:${i}"></i></a></li>`;
    })
    .join('');

  return `<div class="chart">
      <div class="chart-plot">
        <span class="grid-line" style="bottom:70%"><em>70<span> High</span></em></span>
        <span class="grid-line" style="bottom:35%"><em>35<span> Medium</span></em></span>
        <ol class="bars">${bars}</ol>
      </div>
      <div class="chart-axis" style="--bars:${scored.length}"><span>${e(relativeTime(scored[0].session.createdAt))}</span><span>Latest review</span></div>
    </div>`;
}

export function statList(stats) {
  const items = [
    ['Pull requests', stats.totalPullRequests],
    ['Reviews run', stats.totalReviews],
    ['Average risk', stats.averageRiskScore],
    ['Critical findings', stats.criticalIssues],
    ['Repositories', stats.totalRepositories],
  ];
  return items.map(([label, value]) => `<div><dt>${label}</dt><dd>${e(value)}</dd></div>`).join('');
}

export function severityPanel(stats) {
  const counts = [stats.criticalIssues, stats.highIssues, stats.mediumIssues, stats.lowIssues];
  if (counts.every((count) => !count)) return emptyState('No findings yet', 'Problems found in reviews are counted here.');

  const segments = SEVERITIES.map((severity, i) =>
    counts[i] ? `<i data-severity="${severity}" style="flex-grow:${Number(counts[i])}"></i>` : ''
  ).join('');
  const rows = SEVERITIES.map(
    (severity, i) => `<div><dt>${severityTag(severity)}</dt><dd>${e(counts[i])}</dd></div>`
  ).join('');
  return `<div class="stack" aria-hidden="true">${segments}</div><dl class="tally">${rows}</dl>`;
}

export function verdictPanel({ recommendations: r }) {
  const rows = [
    ['REQUEST_CHANGES', r.requestChanges],
    ['COMMENT', r.comment],
    ['APPROVE', r.approve],
  ];
  return `<dl class="tally">${rows
    .map(([recommendation, count]) => `<div><dt>${verdictTag({ status: 'COMPLETED', recommendation })}</dt><dd>${e(count)}</dd></div>`)
    .join('')}</dl>`;
}

/* ---- Pull request rows --------------------------------------------------- */

const ghLink = (url, label) => {
  const safe = sanitizeUrl(url);
  return safe
    ? `<a class="icon-btn" href="${e(safe)}" target="_blank" rel="noopener noreferrer" aria-label="${e(label)}" title="Open on GitHub">${icon('external')}</a>`
    : '';
};

const findingsText = (session) => {
  if (session?.status !== 'COMPLETED') return '';
  if (!session.totalIssues) return 'No findings';
  const critical = session.criticalIssues ? `, ${session.criticalIssues} critical` : '';
  return plural(session.totalIssues, 'finding') + critical;
};

function row({ number, title, meta, session, action }) {
  const name = `<span class="num">#${e(number)}</span> ${e(title)}`;
  return `<li class="row">
    ${riskMeter(session?.riskScore)}
    <div class="row-main">
      ${session ? `<a class="row-title" href="#review/${e(session.id)}">${name}</a>` : `<span class="row-title">${name}</span>`}
      <p class="row-meta">${meta.filter(Boolean).map((part) => `<span>${part}</span>`).join('')}</p>
    </div>
    <div class="row-verdict">${verdictTag(session)}<small>${e(findingsText(session))}</small></div>
    <div class="row-action">${action ?? ''}</div>
  </li>`;
}

export function pullRequestRows(prs, { branches = true } = {}) {
  return `<ul class="rows">${prs
    .map((pr) => {
      const session = pr.reviewSessions?.[0];
      const review = session
        ? ''
        : `<button class="btn" data-action="rerun" data-pr-id="${e(pr.id)}">Review<span class="sr-only"> #${e(pr.number)}</span></button>`;
      return row({
        number: pr.number,
        title: pr.title,
        session,
        meta: [
          e(pr.repository?.fullName),
          e(pr.author),
          branches && `<code>${e(pr.headBranch)} → ${e(pr.baseBranch)}</code>`,
          pr.state && pr.state !== 'OPEN' && (pr.state === 'MERGED' ? 'Merged' : 'Closed'),
          session && e(relativeTime(session.createdAt)),
        ],
        action: review + ghLink(pr.htmlUrl, `Open #${pr.number} on GitHub`),
      });
    })
    .join('')}</ul>`;
}

export function recentRows(reviews) {
  if (!reviews.length) return emptyState('No reviews yet', 'Open a pull request in a connected repository to start one.');
  return `<ul class="rows">${reviews
    .map((review) =>
      row({
        number: review.prNumber,
        title: review.prTitle,
        session: review,
        meta: [e(review.repoFullName), e(relativeTime(review.createdAt))],
      })
    )
    .join('')}</ul>`;
}

/* ---- Repositories -------------------------------------------------------- */

export function repositoryList(repositories) {
  if (!repositories.length) {
    return emptyState('No repositories connected', 'Add repositories on GitHub to start automatic reviews. If you just did, refresh from GitHub.');
  }
  return `<ul class="repos">${repositories
    .map(
      (repo) => `<li class="repo">
      <div class="repo-head">
        <h2>${e(repo.fullName)}</h2>
        <p class="row-meta"><span>${repo.isPrivate ? 'Private' : 'Public'}</span><span><code>${e(repo.defaultBranch)}</code></span><span>${e(plural(repo._count?.pullRequests ?? 0, 'pull request'))}</span>${repo.installation?.isSuspended ? '<span>GitHub App suspended</span>' : ''}</p>
      </div>
      <blockquote class="${repo.customPrompt ? '' : 'is-empty'}">${repo.customPrompt ? e(repo.customPrompt) : 'No review rules yet. The reviewer uses its general checks.'}</blockquote>
      <div class="repo-foot">
        <label class="switch"><input type="checkbox" role="switch" data-action="toggle-auto-review" data-repo-id="${e(repo.id)}" ${repo.autoReviewEnabled ? 'checked' : ''}><span>Review automatically<span class="sr-only"> in ${e(repo.fullName)}</span></span></label>
        <button class="btn" data-action="open-repo" data-repo-id="${e(repo.id)}">${repo.customPrompt ? 'Edit rules' : 'Add rules'}<span class="sr-only"> for ${e(repo.fullName)}</span></button>
      </div>
    </li>`
    )
    .join('')}</ul>`;
}

/* ---- Review report ------------------------------------------------------- */

function codeBlock(comment) {
  const lines = parseHunk(comment.diffHunk, comment.lineNumber, comment.side).filter((line) => line.type !== 'hunk' || line.text);
  if (!lines.length) return '';
  const sign = { add: '+', del: '−', ctx: '', hunk: '' };
  return `<div class="code" tabindex="0" role="region" aria-label="Code around line ${e(comment.lineNumber)}"><div>${lines
    .map((line) => `<div class="line" data-type="${line.type}"${line.target ? ' data-target' : ''}><span>${line.no ?? ''}</span><span>${sign[line.type]}</span><code>${e(line.text) || ' '}</code></div>`)
    .join('')}</div></div>`;
}

function finding(comment) {
  const suggestion = comment.suggestion
    ? `<div class="fix"><div class="fix-head"><span>Suggested fix</span>
        <button class="btn btn-quiet" data-action="copy" data-copy="${e(comment.suggestion)}">${icon('copy')}<span>Copy</span></button></div>
        <pre tabindex="0"><code>${e(comment.suggestion)}</code></pre></div>`
    : '';
  return `<article class="finding">
    <header>${severityTag(comment.severity)}<span>${e(CATEGORY_LABEL[comment.category] ?? comment.category)}</span><span>Line ${e(comment.lineNumber)}</span></header>
    <h3>${prose(comment.title)}</h3>
    <p>${prose(comment.message)}</p>
    ${codeBlock(comment)}${suggestion}
  </article>`;
}

const VERDICT_SENTENCE = {
  approve: 'Ready to approve',
  changes: 'Needs changes before merging',
  comment: 'Fine to merge, with comments',
  running: 'Review in progress',
  failed: 'The review did not finish',
};

/** The AI's file-by-file summary. Older reviews were stored without one. */
function whatChanged(session) {
  const entries = session.rawAiResponse?.walkthrough;
  if (session.status !== 'COMPLETED' || !Array.isArray(entries) || !entries.length) return '';
  return `<section class="changes"><h2>What changed</h2><ul class="rows">${entries
    .map((entry) => `<li><div>${(entry.files ?? []).map((file) => `<code>${e(file)}</code>`).join('')}</div><p>${prose(entry.change)}</p></li>`)
    .join('')}</ul></section>`;
}

/** Files the reviewer did not read. Older reviews did not record this. */
function notReviewed(session) {
  const listed = session.rawAiResponse?.unreviewedFiles ?? [];
  const beyond = session.rawAiResponse?.filesBeyondLimit ?? 0;
  const total = listed.length + beyond;
  if (session.status !== 'COMPLETED' || !total) return '';
  const rows = listed.map((file) => `<li><div><code>${e(file.path)}</code></div><p>${e(file.reason)}</p></li>`);
  if (beyond) rows.push(`<li><div>${e(plural(beyond, 'more file'))}</div><p>beyond the limit on files per review</p></li>`);
  return `<section class="changes"><h2>Not reviewed (${e(total)})</h2><p>Check ${total === 1 ? 'this file' : 'these files'} yourself before you merge.</p><ul class="rows">${rows.join('')}</ul></section>`;
}

const RUNS_SHOWN = 6;

export function report(session, history, filter, back = '#pull-requests') {
  const pr = session.pullRequest;
  const verdict = verdictOf(session);
  const comments = session.comments ?? [];
  const counts = countBySeverity(comments);
  const files = groupByFile(comments.filter((comment) => filter === 'ALL' || comment.severity === filter));
  const band = riskBand(session.riskScore);
  const done = session.status === 'COMPLETED';
  const skipped = notReviewed(session);

  // The API posts one review per commit and model, so do not offer a second.
  const postedElsewhere = history.some(
    (run) => run.id !== session.id && run.publishedAt && run.commitSha === session.commitSha && run.aiModel === session.aiModel
  );
  const publish =
    done && !session.publishedAt && !postedElsewhere
      ? `<button class="btn" data-action="publish" data-session-id="${e(session.id)}">Post to GitHub</button>`
      : '';

  const summary =
    verdict.id === 'failed'
      ? session.errorMessage || 'No reason was recorded. Run the review again.'
      : verdict.id === 'running'
        ? 'The reviewer is reading the diff. This page updates when it finishes.'
        : session.summary || 'No summary was written for this review.';

  const facts = [
    session.commitSha && `Commit <code>${e(session.commitSha.slice(0, 7))}</code>`,
    e(relativeTime(session.createdAt)),
    session.aiModel && e(session.aiModel),
    session.executionTimeMs && `${Math.max(1, Math.round(session.executionTimeMs / 1000))} s`,
    done && (session.publishedAt ? 'Posted to GitHub' : postedElsewhere ? 'Already posted for this commit' : 'Not posted to GitHub'),
  ];

  const filters = ['ALL', ...SEVERITIES.filter((severity) => counts[severity])]
    .map((severity) => `<button data-action="filter-findings" data-severity-filter="${severity}" aria-pressed="${filter === severity}">${severity === 'ALL' ? 'All' : SEVERITY_LABEL[severity]} <span>${severity === 'ALL' ? comments.length : counts[severity]}</span></button>`)
    .join('');

  const findings = !comments.length
    ? done
      ? emptyState('No findings', 'The reviewer read the diff and had nothing to flag.')
      : ''
    : files
        .map((file, i) => `<section class="file" id="file-${i}"><h2><code>${e(file.path)}</code></h2>${file.items.map(finding).join('')}</section>`)
        .join('');

  const nav = files.length
    ? `<nav aria-label="Files with findings"><h2>Files</h2><ul>${files
        .map((file, i) => `<li><button data-action="jump" data-target-id="file-${i}" title="${e(file.path)}"><i data-severity="${e(file.items[0].severity)}"></i><span>${e(file.path)}</span><b>${file.items.length}</b></button></li>`)
        .join('')}</ul></nav>`
    : '';

  const runItems = history.map(
    (run) => `<li><a href="#review/${e(run.id)}" ${run.id === session.id ? 'aria-current="true"' : ''}><span>${e(relativeTime(run.createdAt))}</span><b>${typeof run.riskScore === 'number' ? e(run.riskScore) : e(verdictOf(run).label)}</b></a></li>`
  );
  const older = runItems.slice(RUNS_SHOWN);
  const olderOpen = history.findIndex((run) => run.id === session.id) >= RUNS_SHOWN;
  const runs = history.length > 1
    ? `<nav aria-label="Review runs"><h2>Runs</h2><ul>${runItems.slice(0, RUNS_SHOWN).join('')}</ul>${
        older.length ? `<details${olderOpen ? ' open' : ''}><summary>${older.length} older</summary><ul>${older.join('')}</ul></details>` : ''
      }</nav>`
    : '';

  return `<a class="back" href="${e(back)}">${icon('back')}Pull requests</a>
    <header class="report-head">
      <div><h1 tabindex="-1"><span class="num">#${e(pr.number)}</span> ${e(pr.title)}</h1>
        <p class="row-meta"><span>${e(pr.repository.fullName)}</span><span>${e(pr.author)}</span><span><code>${e(pr.headBranch)} → ${e(pr.baseBranch)}</code></span></p></div>
      <div class="report-actions">${ghLink(pr.htmlUrl, 'Open on GitHub')}${publish}
        <button class="btn btn-primary" data-action="rerun" data-pr-id="${e(session.prId)}" ${isRunning(session) ? 'disabled' : ''}>${icon('rerun')}Review again</button></div>
    </header>
    <section class="slab outcome" data-outcome="${verdict.id}" aria-label="Outcome">
      <div class="outcome-text"><p class="outcome-verdict" data-verdict="${verdict.id}">${icon(verdict.id)}${skipped && (verdict.id === 'approve' || verdict.id === 'comment') ? 'Only partly reviewed' : VERDICT_SENTENCE[verdict.id]}</p>
        <p class="outcome-summary">${prose(summary)}</p>
        <p class="row-meta">${facts.filter(Boolean).map((fact) => `<span>${fact}</span>`).join('')}</p></div>
      ${band.id === 'none' ? '' : `<div class="outcome-risk">${riskMeter(session.riskScore)}<p>${band.label} risk</p></div>`}
    </section>
    ${skipped}
    ${whatChanged(session)}
    <div class="report-body">
      ${nav || runs ? `<aside>${nav}${runs}</aside>` : ''}
      <div class="findings">${comments.length ? `<div class="segments" role="group" aria-label="Filter findings by severity">${filters}</div>` : ''}${findings}</div>
    </div>`;
}
