import { sanitizeUrl } from './sanitize.js';
import { api } from './js/api.js';
import { filterPullRequests, isRunning, plural } from './js/format.js';
import * as motion from './js/motion.js';
import * as views from './js/views.js';

const $ = (id) => document.getElementById(id);

const TABS = ['overview', 'pull-requests', 'repositories'];
const POLL_MS = 6000;
const EARLY_GATE_MS = 1200;

const AUTH_ERROR_MESSAGES = {
  state: 'Your sign-in link expired or was already used. Connect GitHub again.',
  missing_code: 'GitHub did not return an authorization code. Try again.',
  auth_failed: 'GitHub sign-in failed. Check the server logs, then try again.',
};

const state = {
  authenticated: false,
  route: { view: 'overview', id: null },
  prs: [],
  repositories: [],
  session: null,
  history: [],
  severity: 'ALL',
  editingRepoId: null,
  pollTimer: null,
  awaitingInstall: false,
};

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function init() {
  applyTheme(readTheme());
  bindEvents();

  const authError = consumeAuthError();
  // A server that sleeps when idle can take a minute to answer. Someone who was
  // signed in sees a wake-up screen; anyone else should not wait to read the page.
  const early = authError || remember('signed-in') ? null : setTimeout(showGate, EARLY_GATE_MS);
  let user;
  try {
    user = await api.me();
  } catch (error) {
    if (error.status === 401) remember('signed-in', null);
    // 401 simply means signed out; anything else is worth explaining.
    showGate(authError ? AUTH_ERROR_MESSAGES[authError] || AUTH_ERROR_MESSAGES.auth_failed : error.status === 401 ? '' : error.message);
    return;
  } finally {
    clearTimeout(early);
  }
  if (!user) {
    showGate();
    return;
  }

  state.authenticated = true;
  remember('signed-in', '1');
  $('auth-gate').hidden = true;
  showUser(user);
  document.body.dataset.state = 'ready';
  $('shell').hidden = false;
  await onRoute();
}

function bindEvents() {
  document.addEventListener('click', onClick);
  document.addEventListener('change', onChange);
  window.addEventListener('hashchange', () => void onRoute(true));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    schedulePoll(0);
    // Back from GitHub's install page: pick up what was added there.
    if (state.awaitingInstall && state.authenticated) {
      state.awaitingInstall = false;
      void refreshRepositories();
    }
  });

  $('pr-search').addEventListener('input', renderPullRequests);
  $('repo-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void saveRepository();
  });

  document.addEventListener('pointerover', (event) => showTip(event.target));
  document.addEventListener('focusin', (event) => showTip(event.target));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') $('tip').hidden = true;
  });
}

const ACTIONS = {
  login: () => {
    window.location.href = '/api/auth/github';
    // Still here after a moment: the server is probably waking up.
    setTimeout(() => toast('Connecting. If the server was asleep, this can take up to a minute.', 'wait'), 2500);
  },
  skip: (_target, event) => {
    // The hash belongs to the router, so move focus by hand.
    event.preventDefault();
    $('main').focus();
  },
  logout: () => void logout(),
  theme: (target) => {
    const dark = getComputedStyle(document.documentElement).colorScheme.trim() === 'dark'
      || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
    motion.themeReveal(target, () => applyTheme(dark ? 'light' : 'dark', true));
  },
  refresh: (target) => void busy(target, () => loadOverview()),
  retry: () => void onRoute(),
  rerun: (target) => void busy(target, () => rerun(target.dataset.prId)),
  publish: (target) => void busy(target, () => publish(target.dataset.sessionId)),
  'refresh-repos': (target) => void busy(target, refreshRepositories),
  install: () => {
    state.awaitingInstall = true;
  },
  copy: (target) => void copy(target),
  jump: (target) =>
    $(target.dataset.targetId)?.scrollIntoView({
      behavior: motion.isReduced() ? 'auto' : 'smooth',
    }),
  'filter-findings': (target) => {
    state.severity = target.dataset.severityFilter;
    renderReport();
    document.querySelector(`[data-severity-filter="${state.severity}"]`)?.focus();
  },
  'open-repo': (target) => openRepository(target.dataset.repoId),
  'close-repo': () => $('repo-dialog').close(),
};

function onClick(event) {
  const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
  if (target && target.type !== 'checkbox') ACTIONS[target.dataset.action]?.(target, event);
}

function onChange(event) {
  if (event.target.matches?.('.toolbar select')) renderPullRequests();
  if (event.target.dataset?.action === 'toggle-auto-review') void toggleAutoReview(event.target);
}

// ---------------------------------------------------------------------------
// Routing: #overview, #pull-requests, #repositories, #review/<session id>
// ---------------------------------------------------------------------------

function parseHash() {
  const [view, id] = window.location.hash.slice(1).split('/');
  if (view === 'review' && id) {
    try {
      return { view, id: decodeURIComponent(id) };
    } catch {
      return { view: 'overview', id: null };
    }
  }
  return { view: TABS.includes(view) ? view : 'overview', id: null };
}

async function onRoute(moveFocus = false) {
  if (!state.authenticated) return;
  state.route = parseHash();
  $('tip').hidden = true;

  const { view, id } = state.route;
  document.querySelectorAll('.view').forEach((el) => {
    el.hidden = el.id !== `view-${view}`;
  });
  const tab = view === 'review' ? 'pull-requests' : view;
  document.querySelectorAll('#nav-tabs a').forEach((link) => {
    if (link.dataset.tab === tab) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

  if (moveFocus) window.scrollTo(0, 0);
  const settle = motion.enter($(`view-${view}`));
  if (view === 'overview') await loadOverview();
  else if (view === 'pull-requests') await loadPullRequests();
  else if (view === 'repositories') await loadRepositories();
  else {
    state.severity = 'ALL';
    if (state.session?.id !== id) setHtml('view-review', '<p class="loading">Loading the review…</p>');
    await loadReport(id);
  }
  settle();

  if (moveFocus && state.route.view === view && state.route.id === id) {
    document.querySelector(`#view-${view} h1`)?.focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

function showUser(user) {
  $('user-name').textContent = user.username || '';
  $('user-initial').textContent = (user.username || '?').charAt(0).toUpperCase();
  const url = sanitizeUrl(user.avatarUrl);
  if (url) {
    const avatar = $('user-avatar');
    avatar.addEventListener('load', () => {
      avatar.hidden = false;
    });
    avatar.src = url;
  }
}

function showGate(message = '') {
  state.authenticated = false;
  clearTimeout(state.pollTimer);
  if ($('repo-dialog').open) $('repo-dialog').close();
  document.body.dataset.state = 'ready';
  $('shell').hidden = true;
  $('auth-gate').hidden = false;
  motion.revealOnScroll(document.querySelectorAll('.gate main > section:not(.gate-hero)'));
  $('auth-error').textContent = message;
  $('auth-error').hidden = !message;
}

/** Reads and clears `?auth_error=` so a refresh does not replay it. */
function consumeAuthError() {
  const url = new URL(window.location.href);
  const reason = url.searchParams.get('auth_error');
  if (!reason) return null;
  url.searchParams.delete('auth_error');
  window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  return reason;
}

async function logout() {
  try {
    await api.logout();
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  remember('signed-in', null);
  // A full reload drops every cached record from memory.
  window.location.replace(window.location.pathname);
}

/** Shared failure path. An expired session always leads back to sign-in. */
function fail(error, targetId) {
  if (error.status === 401) showGate('Your session ended. Connect GitHub again to continue.');
  else if (targetId) setHtml(targetId, views.errorState(error.message));
  else toast(error.message, 'error');
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

async function loadOverview() {
  const [stats, prs, repos] = await Promise.allSettled([api.stats(), api.pullRequests(), api.repositories()]);

  if (prs.status === 'fulfilled') {
    state.prs = prs.value;
    $('hero-title').textContent = views.headline(state.prs);
    setHtml('hero-chart', views.riskTimeline(state.prs));
    // The chips are a bonus: without the repository list they show less.
    setHtml('hero-chips', views.statusChips(state.prs, repos.value));
    const blocked = filterPullRequests(state.prs, { verdict: 'changes', sort: 'risk' }).filter((pr) => pr.state === 'OPEN');
    $('blocked').hidden = blocked.length === 0;
    setHtml('blocked-list', views.pullRequestRows(blocked.slice(0, 5), { branches: false }));
  } else {
    $('hero-title').textContent = 'Your reviews didn’t load';
    fail(prs.reason, 'hero-chart');
  }

  if (stats.status === 'fulfilled') {
    if (setHtml('stats', views.statList(stats.value)) && $('view-overview').dataset.entering !== undefined) {
      motion.countUp($('stats').querySelectorAll('dd'));
    }
    setHtml('recent-list', views.recentRows(stats.value.recentReviews));
    setHtml('severity-panel', views.severityPanel(stats.value));
    setHtml('verdict-panel', views.verdictPanel(stats.value));
  } else {
    fail(stats.reason, 'recent-list');
  }
  schedulePoll();
}

async function loadPullRequests() {
  try {
    state.prs = await api.pullRequests();
  } catch (error) {
    fail(error, 'pr-list');
    return;
  }

  const select = $('pr-repo');
  const chosen = select.value;
  const repos = new Map(state.prs.filter((pr) => pr.repository).map((pr) => [pr.repository.id, pr.repository.fullName]));
  select.replaceChildren(
    new Option('All repositories', ''),
    ...[...repos].sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) => new Option(name, id))
  );
  if (repos.has(chosen)) select.value = chosen;

  renderPullRequests();
  schedulePoll();
}

function renderPullRequests() {
  const shown = filterPullRequests(state.prs, {
    query: $('pr-search').value,
    verdict: $('pr-verdict').value,
    repoId: $('pr-repo').value,
    sort: $('pr-sort').value,
  });
  $('pr-count').textContent =
    shown.length === state.prs.length ? plural(shown.length, 'pull request') : `${shown.length} of ${plural(state.prs.length, 'pull request')}`;

  if (shown.length) setHtml('pr-list', views.pullRequestRows(shown));
  else if (state.prs.length) setHtml('pr-list', views.emptyState('Nothing matches', 'Try a different search or clear a filter.'));
  else setHtml('pr-list', views.emptyState('No pull requests yet', 'Open one in a connected repository, or use Refresh from GitHub on the Repositories page.'));
}

async function loadRepositories() {
  void showInstallLink();
  try {
    state.repositories = await api.repositories();
    setHtml('repo-list', views.repositoryList(state.repositories));
  } catch (error) {
    fail(error, 'repo-list');
  }
}

async function showInstallLink() {
  const link = $('install-link');
  if (link.href) return;
  const url = sanitizeUrl(await api.installUrl().catch(() => null));
  if (!url) return;
  link.href = url;
  link.hidden = false;
}

async function loadReport(id) {
  const isCurrent = () => state.route.view === 'review' && state.route.id === id;
  try {
    const session = await api.session(id);
    // History is a side panel: losing it must not hide the report.
    const history = await api.history(session.prId).catch(() => []);
    if (!isCurrent()) return;
    state.session = session;
    state.history = history;
    renderReport();
    schedulePoll();
  } catch (error) {
    if (!isCurrent()) return;
    state.session = null;
    fail(error, 'view-review');
  }
}

function renderReport() {
  if (state.session) setHtml('view-review', views.report(state.session, state.history, state.severity));
}

/** While a review is running, refresh the open page until it settles. */
function schedulePoll(delay = POLL_MS) {
  clearTimeout(state.pollTimer);
  const { view, id } = state.route;
  const running =
    view === 'review' ? isRunning(state.session) : view !== 'repositories' && state.prs.some((pr) => isRunning(pr.reviewSessions?.[0]));
  if (!running || document.hidden || !state.authenticated) return;

  state.pollTimer = setTimeout(() => {
    if (view === 'overview') void loadOverview();
    else if (view === 'pull-requests') void loadPullRequests();
    else void loadReport(id);
  }, delay);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function rerun(prId) {
  try {
    const session = await api.rerun(prId);
    toast('Review started');
    window.location.hash = `review/${session.id}`;
  } catch (error) {
    fail(error);
  }
}

async function publish(sessionId) {
  try {
    const result = await api.publish(sessionId);
    toast(result.published ? 'Posted to GitHub' : result.reason || 'Nothing was posted', result.published ? 'info' : 'error');
    if (state.route.id === sessionId) await loadReport(sessionId);
  } catch (error) {
    fail(error);
  }
}

async function refreshRepositories() {
  let failed;
  try {
    ({ failed = [] } = await api.refreshRepositories());
  } catch (error) {
    fail(error);
    return;
  }
  await loadRepositories();
  if (failed.length) toast(`Couldn’t read pull requests from ${failed.join(', ')}. Try again later.`, 'error');
  else toast('Repositories and pull requests are up to date');
}

function openRepository(repoId) {
  const repo = state.repositories.find((candidate) => candidate.id === repoId);
  if (!repo) return;
  state.editingRepoId = repoId;
  $('repo-dialog-name').textContent = repo.fullName;
  $('repo-prompt').value = repo.customPrompt || '';
  $('repo-auto').checked = Boolean(repo.autoReviewEnabled);
  $('repo-error').hidden = true;
  $('repo-dialog').showModal();
}

async function saveRepository() {
  await busy($('repo-save'), async () => {
    try {
      await api.updateRepository(state.editingRepoId, {
        customPrompt: $('repo-prompt').value.trim() || null,
        autoReviewEnabled: $('repo-auto').checked,
      });
    } catch (error) {
      if (error.status === 401) {
        fail(error);
        return;
      }
      // Keep the dialog open so nothing typed is lost.
      $('repo-error').textContent = error.message;
      $('repo-error').hidden = false;
      return;
    }
    $('repo-dialog').close();
    toast('Rules saved');
    await loadRepositories();
  });
}

async function toggleAutoReview(input) {
  const enabled = input.checked;
  input.disabled = true;
  try {
    await api.updateRepository(input.dataset.repoId, { autoReviewEnabled: enabled });
    const repo = state.repositories.find((candidate) => candidate.id === input.dataset.repoId);
    if (repo) repo.autoReviewEnabled = enabled;
    toast(enabled ? 'Automatic reviews on' : 'Automatic reviews off');
  } catch (error) {
    input.checked = !enabled;
    fail(error);
  } finally {
    input.disabled = false;
  }
}

async function copy(button) {
  try {
    await navigator.clipboard.writeText(button.dataset.copy || '');
  } catch {
    toast('Copying was blocked by the browser. Select the code instead.', 'error');
    return;
  }
  const label = button.querySelector('span');
  label.textContent = 'Copied';
  setTimeout(() => {
    label.textContent = 'Copy';
  }, 1500);
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

const rendered = new Map();

/** Skips identical markup, so polling never steals focus or scroll position. */
/** Returns whether the page changed. */
function setHtml(id, html) {
  if (rendered.get(id) === html) return false;
  rendered.set(id, html);
  $(id).innerHTML = html;
  return true;
}

async function busy(button, task) {
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    await task();
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

function toast(message, kind = 'info') {
  const el = document.createElement('p');
  el.textContent = message;
  el.dataset.kind = kind;
  $('toasts').append(el);
  setTimeout(() => el.remove(), { error: 7000, wait: 60_000 }[kind] ?? 3000);
}

function showTip(node) {
  const target = node instanceof Element ? node.closest('[data-tip]') : null;
  const tip = $('tip');
  if (!target) {
    tip.hidden = true;
    return;
  }
  const sub = document.createElement('span');
  sub.textContent = target.dataset.tipSub || '';
  tip.replaceChildren(target.dataset.tip, sub);
  tip.hidden = false;

  // Bars grow in with a transform, so measure their layout height, not their rect.
  const anchor = target.getBoundingClientRect();
  const top = anchor.bottom - (target.querySelector('i')?.offsetHeight ?? anchor.height);
  const box = tip.getBoundingClientRect();
  const left = Math.min(Math.max(8, anchor.left + anchor.width / 2 - box.width / 2), window.innerWidth - box.width - 8);
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.max(8, top - box.height - 8)}px`;
}

function readTheme() {
  try {
    return localStorage.getItem('theme');
  } catch {
    return null;
  }
}

/** Reads a small preference, or stores it when a value is given (null removes it). */
function remember(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private browsing: nothing is kept between visits.
  }
  return null;
}

function applyTheme(theme, save = false) {
  if (theme !== 'light' && theme !== 'dark') return;
  document.documentElement.dataset.theme = theme;
  if (save) remember('theme', theme);
}

void init();
