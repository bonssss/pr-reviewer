import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { GitHubService, WebhookDeliverySummary } from '../modules/github/github.service.js';

/**
 * GitHub gives a webhook ten seconds and never retries on its own. A host that
 * sleeps when idle needs longer than that to wake, so the event that woke it is
 * lost. Once awake we ask GitHub to send recent failures again. Deliveries keep
 * their id, so the idempotency ledger ignores any that did get through.
 */
const EVENTS = new Set(['pull_request', 'issue_comment', 'installation', 'installation_repositories']);
/** Older events may describe a pull request that has moved on since. */
const WINDOW_MS = 30 * 60_000;
/** GitHub may still be waiting for our answer to anything newer. */
const SETTLE_MS = 15_000;
const MAX_ATTEMPTS = 4;
const FIRST_CHECK_MS = 10_000;
const INTERVAL_MS = 60_000;

/** Ids of the deliveries to ask for again, oldest first. */
export function selectMissedDeliveries(deliveries: WebhookDeliverySummary[], now = Date.now()): string[] {
  const byGuid = new Map<string, WebhookDeliverySummary[]>();
  for (const delivery of deliveries) {
    if (!EVENTS.has(delivery.event)) continue;
    byGuid.set(delivery.guid, [...(byGuid.get(delivery.guid) ?? []), delivery]);
  }

  const time = (delivery: WebhookDeliverySummary) => Date.parse(delivery.delivered_at);
  const missed: WebhookDeliverySummary[] = [];
  for (const attempts of byGuid.values()) {
    if (attempts.some(({ status_code: code }) => code >= 200 && code < 300)) continue;
    if (attempts.length >= MAX_ATTEMPTS) continue;
    attempts.sort((a, b) => time(a) - time(b));
    const latest = attempts[attempts.length - 1];
    if (now - time(attempts[0]) > WINDOW_MS || now - time(latest) < SETTLE_MS) continue;
    missed.push(latest);
  }
  return missed.sort((a, b) => time(a) - time(b)).map(({ id }) => id);
}

export async function redeliverMissed(): Promise<number> {
  const ids = selectMissedDeliveries(await GitHubService.listWebhookDeliveries());
  for (const id of ids) await GitHubService.redeliverWebhook(id);
  if (ids.length > 0) logger.info({ count: ids.length }, 'Asked GitHub to resend missed webhooks');
  return ids.length;
}

/** Production only: a developer's machine must not trigger redeliveries to the live app. */
export function startMissedDeliveryChecks(): void {
  if (env.NODE_ENV !== 'production' || !GitHubService.isConfigured()) return;
  const check = () => {
    redeliverMissed().catch((error) => logger.warn({ error }, 'Could not check for missed webhooks'));
  };
  setTimeout(check, FIRST_CHECK_MS).unref();
  setInterval(check, INTERVAL_MS).unref();
}
