/** Thin fetch wrapper: same-origin cookies, JSON, and errors worth showing. */

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function request(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new ApiError('Can’t reach the server. Check that it is running, then try again.', 0);
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.message || data?.error || `The server answered with an error (${res.status}).`, res.status);
  return data;
}

const id = encodeURIComponent;

/** `list` as kept in the address (see parseList), turned into an API query. */
function query({ q, verdict, state, repo, sort, page = 1 }, size) {
  const params = new URLSearchParams({ limit: size, page });
  if (q) params.set('search', q);
  if (verdict) params.set('verdict', verdict);
  if (state) params.set('state', state.toUpperCase());
  if (repo) params.set('repoId', repo);
  if (sort) params.set('sort', sort);
  return params;
}

export const api = {
  me: () => request('/api/auth/me').then((data) => data.user),
  logout: () => request('/api/auth/logout', { method: 'POST' }),
  overview: () => request('/api/dashboard/stats'),
  pullRequests: (list, size) => request(`/api/dashboard/prs?${query(list, size)}`),
  repositories: (list, size) => request(`/api/repositories?${query(list, size)}`),
  repositoryNames: () => request('/api/repositories/names').then((data) => data.repositories),
  installUrl: () => request('/api/repositories/install-url').then((data) => data.url),
  refreshRepositories: () => request('/api/repositories/refresh', { method: 'POST' }),
  updateRepository: (repoId, body) => request(`/api/repositories/${id(repoId)}`, { method: 'PATCH', body }),
  session: (sessionId) => request(`/api/reviews/session/${id(sessionId)}`).then((data) => data.session),
  publish: (sessionId) =>
    request(`/api/reviews/session/${id(sessionId)}/publish`, { method: 'POST' }).then((data) => data.result),
  history: (prId) => request(`/api/reviews/pr/${id(prId)}/history`).then((data) => data.history),
  rerun: (prId) =>
    request(`/api/reviews/pr/${id(prId)}/rerun`, { method: 'POST' }).then((data) => data.reviewSession),
};
