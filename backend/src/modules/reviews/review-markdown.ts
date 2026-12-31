import { ReviewComment } from '@prisma/client';

/**
 * Everything the reviewer writes on GitHub.
 *
 * One comment per pull request, found again through a hidden marker, holds the
 * live status and the walkthrough. Inline findings go into a review.
 */
export const WALKTHROUGH_MARKER = '<!-- ai-pr-reviewer:walkthrough -->';
const STATUS_START = '<!-- ai-pr-reviewer:status -->';
const STATUS_END = '<!-- /ai-pr-reviewer:status -->';
/** GitHub rejects comment bodies above 65,536 characters. */
const MAX_BODY = 60_000;
const MAX_UNREVIEWED_LISTED = 20;

type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
type Finding = Pick<
  ReviewComment,
  'filePath' | 'lineNumber' | 'severity' | 'category' | 'title' | 'message' | 'suggestion'
>;

export interface WalkthroughEntry {
  files: string[];
  change: string;
}

export interface WalkthroughParams {
  repoFullName: string;
  commitSha: string;
  summary: string;
  riskScore: number;
  recommendation: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  aiModel: string;
  changes: WalkthroughEntry[];
  findings: Finding[];
  /** Findings that could not be placed on a changed line, shown in full here. */
  unplaced?: Finding[];
  /** Changed files the reviewer did not read, and why. */
  unreviewedFiles?: Array<{ path: string; reason: string }>;
  /** Changed files beyond the file limit, whose names are unknown. */
  filesBeyondLimit?: number;
  executionTimeMs?: number | null;
}

const SEVERITY: Record<Severity, { icon: string; label: string }> = {
  CRITICAL: { icon: '🔴', label: 'Critical' },
  HIGH: { icon: '🟠', label: 'High' },
  MEDIUM: { icon: '🟡', label: 'Medium' },
  LOW: { icon: '🔵', label: 'Low' },
};
const SEVERITY_ORDER = Object.keys(SEVERITY) as Severity[];

const CATEGORY: Record<string, string> = {
  BUG: 'Bug',
  SECURITY: 'Security',
  PERFORMANCE: 'Performance',
  CODE_STYLE: 'Code style',
  TEST_COVERAGE: 'Test coverage',
  BEST_PRACTICE: 'Best practice',
};

/**
 * AI text is derived from untrusted pull request content, so outside of code
 * spans it must not notify people, add HTML or hide a link behind other text.
 */
export function safeText(text: string): string {
  return text
    .split(/(`[^`\n]+`)/)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(/<(?=[A-Za-z/!?])/g, '&lt;')
            .replace(/@(?=[A-Za-z0-9])/g, '@\u200b')
            .replace(/\]\(/g, ']\u200b(')
    )
    .join('');
}

const cell = (text: string) => safeText(text).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
const codeSpan = (text: string) => `\`${text.replace(/[`|\n]/g, '')}\``;

/** A code block whose fence is longer than any backtick run inside it. */
function fenced(code: string, language = ''): string {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${code}\n${fence}`;
}

const location = (params: Pick<WalkthroughParams, 'repoFullName' | 'commitSha'>, finding: Finding) => {
  const path = finding.filePath.split('/').map(encodeURIComponent).join('/');
  const name = finding.filePath.split('/').pop() ?? finding.filePath;
  return `[${codeSpan(`${name}:${finding.lineNumber}`)}](https://github.com/${params.repoFullName}/blob/${params.commitSha}/${path}#L${finding.lineNumber})`;
};

const riskLabel = (score: number) => (score >= 70 ? 'High risk' : score >= 35 ? 'Medium risk' : 'Low risk');

/** Ten-step bar, so the risk is readable at a glance in a plain comment. */
const riskBar = (score: number) => {
  const filled = Math.min(10, Math.max(score > 0 ? 1 : 0, Math.round(score / 10)));
  return `\`${'█'.repeat(filled)}${'░'.repeat(10 - filled)}\``;
};

const verdict = (recommendation: WalkthroughParams['recommendation'], count: number, partial: boolean) =>
  recommendation === 'REQUEST_CHANGES'
    ? '> [!CAUTION]\n> **Needs changes before merging.**'
    : partial
      ? '> [!WARNING]\n> **Only partly reviewed.** Nothing blocking in the files that were read.'
      : recommendation === 'APPROVE'
        ? `> [!TIP]\n> **Ready to approve.**${count ? '' : ' No problems found.'}`
        : '> [!NOTE]\n> **Nothing blocking,** but there are suggestions worth a look.';

function unreviewedSection(files: Array<{ path: string; reason: string }>, beyondLimit: number): string {
  const total = files.length + beyondLimit;
  const rows = files
    .slice(0, MAX_UNREVIEWED_LISTED)
    .map(({ path, reason }) => `- ${codeSpan(path)}: ${reason}`);
  const unlisted = files.length - rows.length;
  if (unlisted > 0) rows.push(`- ${unlisted} more, listed in the dashboard report`);
  if (beyondLimit > 0) {
    rows.push(`- ${beyondLimit} more changed file${beyondLimit === 1 ? '' : 's'} beyond the limit on files per review`);
  }
  return `### Not reviewed (${total})\n\nPlease check ${total === 1 ? 'this file' : 'these files'} yourself.\n\n${rows.join('\n')}`;
}

export function formatWalkthrough(params: WalkthroughParams): string {
  const { findings, unplaced = [], changes, riskScore, unreviewedFiles = [], filesBeyondLimit = 0 } = params;
  const partial = unreviewedFiles.length + filesBeyondLimit > 0;
  const parts: string[] = [
    WALKTHROUGH_MARKER,
    '## Preglance review',
    verdict(params.recommendation, findings.length, partial),
    `**Risk ${riskScore}/100** ${riskBar(riskScore)} ${riskLabel(riskScore)}`,
    ...(partial ? [unreviewedSection(unreviewedFiles, filesBeyondLimit)] : []),
    `### Walkthrough\n\n${safeText(params.summary)}`,
  ];

  if (changes.length > 0) {
    const rows = changes.map(
      ({ files, change }) => `| ${files.map(codeSpan).join('<br>')} | ${cell(change)} |`
    );
    parts.push(`### Changes\n\n| Files | What changed |\n| :--- | :--- |\n${rows.join('\n')}`);
  }

  if (findings.length > 0) {
    const rows = [...findings]
      .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity))
      .map(
        (finding) =>
          `| ${SEVERITY[finding.severity].icon} ${SEVERITY[finding.severity].label} | ${cell(finding.title)} | ${location(params, finding)} |`
      );
    parts.push(
      `### Findings (${findings.length})\n\n| Severity | Finding | Where |\n| :--- | :--- | :--- |\n${rows.join('\n')}`
    );
  }

  if (unplaced.length > 0) {
    parts.push(
      `<details>\n<summary>Findings outside the changed lines (${unplaced.length})</summary>\n\n` +
        unplaced
          .map((finding) => `${location(params, finding)}\n\n${formatInlineComment(finding)}`)
          .join('\n\n---\n\n') +
        '\n\n</details>'
    );
  }

  const seconds = params.executionTimeMs ? ` in ${Math.max(1, Math.round(params.executionTimeMs / 1000))} s` : '';
  const footer = `<sub>Reviewed commit \`${params.commitSha.slice(0, 7)}\` with ${codeSpan(params.aiModel)}${seconds}. This comment updates when you push. Comment \`/review\` to review again.</sub>`;

  let body = parts.join('\n\n');
  if (body.length > MAX_BODY) {
    // Without the optional details; the dashboard always has everything.
    body = parts.filter((part) => !part.startsWith('<details>')).join('\n\n').slice(0, MAX_BODY);
  }
  return `${body}\n\n${footer}`;
}

/**
 * Puts a status banner on the comment. An earlier walkthrough stays readable
 * below it, so a re-review never blanks out the previous result.
 */
export function withStatus(existingBody: string | null, status: string): string {
  const previous = (existingBody ?? '')
    .replace(WALKTHROUGH_MARKER, '')
    .replace(new RegExp(`${STATUS_START}[\\s\\S]*?${STATUS_END}`), '')
    .trim();
  const banner = `${STATUS_START}\n${status}\n${STATUS_END}`;
  return [WALKTHROUGH_MARKER, banner, previous].filter(Boolean).join('\n\n');
}

export const reviewingStatus = (commitSha: string) =>
  `> [!NOTE]\n> **Reviewing commit \`${commitSha.slice(0, 7)}\`…** The walkthrough and comments will appear here shortly.`;

export const failedStatus = (commitSha: string) =>
  `> [!WARNING]\n> **The review of commit \`${commitSha.slice(0, 7)}\` could not be completed.** Comment \`/review\` to try again, or start it from the dashboard.`;

/** Body of the GitHub review that carries the inline comments. */
export function formatReviewBody(inlineCount: number, recommendation: WalkthroughParams['recommendation']): string {
  const lead =
    recommendation === 'REQUEST_CHANGES'
      ? '**Changes requested.**'
      : recommendation === 'APPROVE'
        ? '**Looks good.**'
        : '**Suggestions only.**';
  const count =
    inlineCount === 0 ? '' : ` ${inlineCount} inline comment${inlineCount === 1 ? '' : 's'} below.`;
  return `${lead}${count} The walkthrough comment on this pull request has the full summary.`;
}

/**
 * `committable` code replaces exactly the lines the comment is attached to and
 * gets GitHub's "Commit suggestion" button. Anything else is shown as an
 * example, because committing it could overwrite the wrong lines.
 */
export function formatInlineComment(
  finding: Pick<Finding, 'severity' | 'category' | 'title' | 'message' | 'suggestion'>,
  committable?: string | null
): string {
  const { icon, label } = SEVERITY[finding.severity];
  const parts = [
    `${icon} **${label}** · ${CATEGORY[finding.category] ?? finding.category}`,
    `**${safeText(finding.title)}**`,
    safeText(finding.message),
  ];

  if (committable !== null && committable !== undefined) {
    parts.push(fenced(committable, 'suggestion'));
  } else if (finding.suggestion?.trim()) {
    parts.push(
      `<details>\n<summary>Suggested fix</summary>\n\n${fenced(finding.suggestion.replace(/^(?:[ \t]*\n)+|\s+$/g, ''))}\n\n</details>`
    );
  }
  return parts.join('\n\n');
}
