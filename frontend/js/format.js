/**
 * Pure, DOM-free helpers for the dashboard. Unit tested from
 * backend/tests/frontend-format.test.ts.
 */

export const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

const RISK_BANDS = [
  { min: 70, id: 'high', label: 'High' },
  { min: 35, id: 'medium', label: 'Medium' },
  { min: 0, id: 'low', label: 'Low' },
];

/** Maps a 0-100 score to its band. An absent score is "none", never "low". */
export function riskBand(score) {
  if (typeof score !== 'number' || Number.isNaN(score)) return { id: 'none', label: 'No score' };
  return RISK_BANDS.find((band) => score >= band.min) ?? RISK_BANDS[2];
}

/**
 * The state a person cares about. `status` wins over `recommendation`, because
 * the database defaults `recommendation` to COMMENT before a review finishes.
 */
export function verdictOf(session) {
  if (!session) return { id: 'none', label: 'Not reviewed' };
  if (session.status === 'FAILED') return { id: 'failed', label: 'Review failed' };
  if (isRunning(session)) return { id: 'running', label: 'Reviewing' };
  if (session.recommendation === 'APPROVE') return { id: 'approve', label: 'Approve' };
  if (session.recommendation === 'REQUEST_CHANGES') return { id: 'changes', label: 'Needs changes' };
  return { id: 'comment', label: 'Comments only' };
}

export function isRunning(session) {
  return session?.status === 'PENDING' || session?.status === 'IN_PROGRESS';
}

export function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

export function relativeTime(value, now = Date.now()) {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return '';

  const minutes = Math.max(0, Math.round((now - time) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return plural(days, 'day') + ' ago';
  return new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * Turns a stored diff hunk into numbered lines and marks the one a finding is
 * about. Hunks come from an AI model, so a missing header is expected: numbers
 * are then left out rather than guessed.
 */
export function parseHunk(hunk, lineNumber, side = 'RIGHT') {
  if (!hunk || !String(hunk).trim()) return [];

  const raw = String(hunk).replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  let oldNo = null;
  let newNo = null;

  // A lone line without a header is exactly the line that was flagged.
  if (raw.length === 1 && !raw[0].startsWith('@@')) {
    if (raw[0].startsWith('-')) oldNo = lineNumber;
    else newNo = lineNumber;
  }

  return raw.map((line) => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      return { type: 'hunk', no: null, text: header[3].trim(), target: false };
    }
    if (line.startsWith('@@')) {
      return { type: 'hunk', no: null, text: line.replace(/@@/g, '').trim(), target: false };
    }

    const type = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
    const text = type === 'ctx' ? line.replace(/^ /, '') : line.slice(1);
    const no = type === 'del' ? oldNo : newNo;
    const target =
      no !== null && no === lineNumber && (side === 'LEFT' ? type === 'del' : type !== 'del');

    if (type !== 'add' && oldNo !== null) oldNo += 1;
    if (type !== 'del' && newNo !== null) newNo += 1;
    return { type, no, text, target };
  });
}

/** Groups findings by file, worst file first, worst finding first inside it. */
export function groupByFile(comments) {
  const rank = (comment) => {
    const index = SEVERITIES.indexOf(comment.severity);
    return index === -1 ? SEVERITIES.length : index;
  };
  const files = new Map();
  for (const comment of comments) {
    if (!files.has(comment.filePath)) files.set(comment.filePath, []);
    files.get(comment.filePath).push(comment);
  }
  return [...files]
    .map(([path, items]) => ({
      path,
      items: items.sort((a, b) => rank(a) - rank(b) || a.lineNumber - b.lineNumber),
    }))
    .sort((a, b) => rank(a.items[0]) - rank(b.items[0]) || a.path.localeCompare(b.path));
}

export function countBySeverity(comments) {
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
  for (const comment of comments) if (comment.severity in counts) counts[comment.severity] += 1;
  return counts;
}

/** Filters and page of a list, kept in the address so Back and links work. */
const LIST_KEYS = ['q', 'verdict', 'state', 'repo', 'sort'];

export function parseList(search = '') {
  const params = new URLSearchParams(search);
  const page = Number.parseInt(params.get('page') ?? '1', 10);
  return {
    ...Object.fromEntries(LIST_KEYS.map((key) => [key, params.get(key) ?? ''])),
    page: Number.isInteger(page) && page > 0 ? page : 1,
  };
}

/** The address of a list. Empty filters and page 1 are left out. */
export function listHash(view, list = {}) {
  const params = new URLSearchParams();
  for (const key of LIST_KEYS) if (list[key]) params.set(key, list[key]);
  if (list.page > 1) params.set('page', list.page);
  const search = params.toString();
  return `#${view}${search ? `?${search}` : ''}`;
}

export const isFiltered = (list) => ['q', 'verdict', 'state', 'repo'].some((key) => list[key]);

/** Page numbers to offer: first, last and the current neighbourhood; null is a gap. */
export function pageNumbers(page, pages) {
  const wanted = [1, page - 1, page, page + 1, pages].filter((n) => n >= 1 && n <= pages);
  const numbers = [...new Set(wanted)].sort((a, b) => a - b);
  return numbers.flatMap((n, i) => {
    const skipped = i ? n - numbers[i - 1] - 1 : 0;
    // A gap of one page is shorter to show than to hide.
    return skipped === 0 ? [n] : skipped === 1 ? [n - 1, n] : [null, n];
  });
}
