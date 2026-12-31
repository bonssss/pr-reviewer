import { sanitizeUrl } from './sanitize.js';
import { api } from './js/api.js';
import { isFiltered, isRunning, listHash, parseList, plural } from './js/format.js';
import * as motion from './js/motion.js';
import * as views from './js/views.js';

const $ = (id) => document.getElementById(id);

const TABS = ['overview', 'pull-requests', 'repositories'];
const POLL_MS = 6000;
const SEARCH_DELAY_MS = 250;
const PAGE_SIZE = { 'pull-requests': 25, repositories: 12 };
const EARLY_GATE_MS = 1200;

const AUTH_ERROR_MESSAGES = {
  state: 'Your sign-in link expired or was already used. Connect GitHub again.',
  missing_code: 'GitHub did not return an authorization code. Try again.',
  auth_failed: 'GitHub sign-in failed. Check the server logs, then try again.',
};

const state = {
  authenticated: false,
  route: { view: 'overview', id: null, list: parseList() },
  /** Whether the open page shows a review in progress. */
  running: false,
  /** Where "Pull requests" on a report leads back to. */
  prListHash: '#pull-requests',
  searchTimer: null,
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

  for (const id of ['pr-search', 'repo-search']) {
    $(id).addEventListener('input', () => {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(applyFilters, SEARCH_DELAY_MS);
    });
  }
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
  'clear-filters': () => {
    window.location.hash = state.route.view;
  },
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
  if (event.target.matches?.('.toolbar select')) applyFilters();
  if (event.target.dataset?.action === 'toggle-auto-review') void toggleAutoReview(event.target);
}

// ---------------------------------------------------------------------------
// Routing: #overview, #pull-requests?page=2, #repositories, #review/<session id>
// ---------------------------------------------------------------------------

function parseHash() {
  const [path, search] = window.location.hash.slice(1).split('?');
  const [view, id] = path.split('/');
  const list = parseList(search);
  if (view === 'review' && id) {
    try {
      return { view, id: decodeURIComponent(id), list };
    } catch {
      return { view: 'overview', id: null, list };
    }
  }
  return { view: TABS.includes(view) ? view : 'overview', id: null, list };
}

const FILTERS = {
  'pull-requests': { q: 'pr-search', verdict: 'pr-verdict', state: 'pr-state', repo: 'pr-repo', sort: 'pr-sort' },
  repositories: { q: 'repo-search' },
};

/** Address to controls: when a page opens, or Back is pressed. */
function showFilters() {
  const { view, list } = state.route;
  clearTimeout(state.searchTimer);
  for (const [key, id] of Object.entries(FILTERS[view] ?? {})) $(id).value = list[key];
}

/** Controls to address. Replaces the entry, so Back does not step through typing. */
function applyFilters() {
  clearTimeout(state.searchTimer);
  const { view } = state.route;
  const list = Object.fromEntries(Object.entries(FILTERS[view] ?? {}).map(([key, id]) => [key, $(id).value.trim()]));
  goToList(view, list);
}

function goToList(view, list) {
  window.history.replaceState(null, '', listHash(view, list));
  state.route = parseHash();
  void (view === 'repositories' ? loadRepositories() : loadPullRequests());
}

/**
 * Loads the current page of a list, or null when the user has moved on since.
 * A page past the end (rows were removed) becomes the last one.
 */
async function loadPage(fetchPage) {
  const { route } = state;
  const { view, list } = route;
  const panel = $(view === 'repositories' ? 'repo-list' : 'pr-list');
  panel.setAttribute('aria-busy', 'true');
  try {
    const data = await fetchPage(list, PAGE_SIZE[view]);
    if (state.route !== route) return null;
    const last = Math.max(1, Math.ceil(data.total / PAGE_SIZE[view]));
    if (list.page > last) {
      goToList(view, { ...list, page: last });
      return null;
    }
    return data;
  } catch (error) {
    if (state.route === route) fail(error, panel.id);
    return null;
  } finally {
    if (state.route === route) panel.removeAttribute('aria-busy');
  }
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
  showFilters();
  const settle = motion.enter($(`view-${view}`));
  if (view === 'overview') await loadOverview();
  else if (view === 'pull-requests') {
    void loadRepositoryNames();
    await loadPullRequests();
  }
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
  let data;
  try {
    data = await api.overview();
  } catch (error) {
    $('hero-title').textContent = 'Your reviews didn’t load';
    fail(error, 'hero-chart');
    return;
  }

  const { stats, highlights } = data;
  const { blocked, running } = highlights;
  state.running = running.total > 0;
  $('hero-title').textContent = views.headline(stats.totalPullRequests, blocked.total);
  setHtml('hero-chart', views.riskTimeline(highlights.timeline));
  setHtml('hero-chips', views.statusChips(running, stats.totalRepositories, highlights.autoReviewOn));
  $('blocked').hidden = blocked.total === 0;
  $('blocked-all').hidden = blocked.total <= blocked.pullRequests.length;
  $('blocked-all').textContent = `See all ${blocked.total}`;
  setHtml('blocked-list', views.pullRequestRows(blocked.pullRequests, { branches: false }));

  if (setHtml('stats', views.statList(stats)) && $('view-overview').dataset.entering !== undefined) {
    motion.countUp($('stats').querySelectorAll('dd'));
  }
  setHtml('recent-list', views.recentRows(stats.recentReviews));
  setHtml('severity-panel', views.severityPanel(stats));
  setHtml('verdict-panel', views.verdictPanel(stats));
  schedulePoll();
}

async function loadPullRequests() {
  const data = await loadPage(api.pullRequests);
  if (!data) return;
  const { list } = state.route;
  const { pullRequests, total } = data;
  state.running = pullRequests.some((pr) => isRunning(pr.reviewSessions?.[0]));
  state.prListHash = window.location.hash || '#pull-requests';

  $('pr-count').textContent = isFiltered(list) ? `${plural(total, 'pull request')} found` : plural(total, 'pull request');
  if (total) setHtml('pr-list', views.pullRequestRows(pullRequests));
  else if (isFiltered(list)) setHtml('pr-list', views.noMatches());
  else setHtml('pr-list', views.emptyState('No pull requests yet', 'Open one in a connected repository, or use Refresh from GitHub on the Repositories page.'));
  setHtml('pr-pager', views.pager('pull-requests', list, total, PAGE_SIZE['pull-requests']));
  schedulePoll();
}

/** Fills the repository filter. Without it the rest of the page still works. */
async function loadRepositoryNames() {
  const names = await api.repositoryNames().catch(() => null);
  if (!names) return;
  const select = $('pr-repo');
  select.replaceChildren(new Option('All repositories', ''), ...names.map((repo) => new Option(repo.fullName, repo.id)));
  if (state.route.view === 'pull-requests') select.value = state.route.list.repo;
}

async function loadRepositories() {
  void showInstallLink();
  const data = await loadPage(api.repositories);
  if (!data) return;
  const { list } = state.route;
  const size = PAGE_SIZE.repositories;
  state.repositories = data.repositories;
  // A search box is only useful once there is more than one page.
  $('repo-toolbar').hidden = data.total <= size && !list.q;
  if (!data.total && list.q) setHtml('repo-list', views.noMatches());
  else setHtml('repo-list', views.repositoryList(data.repositories));
  setHtml('repo-pager', views.pager('repositories', list, data.total, size));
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
  if (state.session) setHtml('view-review', views.report(state.session, state.history, state.severity, state.prListHash));
}

/** While a review is running, refresh the open page until it settles. */
function schedulePoll(delay = POLL_MS) {
  clearTimeout(state.pollTimer);
  const { view, id } = state.route;
  const running = view === 'review' ? isRunning(state.session) : view !== 'repositories' && state.running;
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
  if (state.route.view === 'repositories') await loadRepositories();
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
