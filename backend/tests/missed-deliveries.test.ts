import { describe, expect, it, vi } from 'vitest';
import { GitHubService, parseWebhookDeliveries, WebhookDeliverySummary } from '../src/modules/github/github.service.js';
import { redeliverMissed, selectMissedDeliveries } from '../src/webhooks/missed-deliveries.js';

const NOW = Date.parse('2026-12-31T12:00:00Z');
const delivery = (id: number, secondsAgo: number, extra: Partial<WebhookDeliverySummary> = {}) => ({
  id: String(id),
  guid: `guid-${id}`,
  delivered_at: new Date(NOW - secondsAgo * 1000).toISOString(),
  status_code: 504,
  event: 'pull_request',
  ...extra,
});

describe('Webhooks missed while the host was asleep', () => {
  it('asks again for failed pull request, comment and installation events, oldest first', () => {
    const list = [delivery(4, 20, { event: 'issue_comment' }), delivery(3, 40), delivery(2, 60, { event: 'installation' }), delivery(1, 90, { status_code: 0 })];
    expect(selectMissedDeliveries(list, NOW)).toEqual(['1', '2', '3', '4']);
  });

  it('leaves alone what succeeded, is still running, is old, or does not matter', () => {
    const list = [
      delivery(1, 60, { status_code: 202 }),
      delivery(2, 5),
      delivery(3, 45 * 60),
      delivery(4, 60, { event: 'pull_request_review' }),
    ];
    expect(selectMissedDeliveries(list, NOW)).toEqual([]);
  });

  it('stops once a resend succeeded, and gives up after repeated failures', () => {
    const same = (guid: string, codes: number[]) =>
      codes.map((status_code, i) => delivery(i, 600 - i * 60, { guid, status_code }));
    expect(selectMissedDeliveries(same('a', [504, 202]), NOW)).toEqual([]);
    expect(selectMissedDeliveries(same('b', [504, 502]), NOW)).toEqual(['1']);
    expect(selectMissedDeliveries(same('c', [504, 502, 502, 502]), NOW)).toEqual([]);
  });

  it('keeps every digit of GitHub’s ids', () => {
    const json = '[{"id":2057483921746583017,"guid":"g","event":"pull_request","action":"say \\"id\\":5"}]';
    const [parsed] = parseWebhookDeliveries(json);
    expect(parsed.id).toBe('2057483921746583017');
    expect(parsed).toMatchObject({ guid: 'g', action: 'say "id":5' });
  });

  it('sends each missed delivery to GitHub once per check', async () => {
    vi.spyOn(GitHubService, 'listWebhookDeliveries').mockResolvedValue([
      { ...delivery(7, 0), delivered_at: new Date(Date.now() - 60_000).toISOString() },
    ]);
    const resend = vi.spyOn(GitHubService, 'redeliverWebhook').mockResolvedValue();
    expect(await redeliverMissed()).toBe(1);
    expect(resend.mock.calls).toEqual([['7']]);
    vi.restoreAllMocks();
  });
});
