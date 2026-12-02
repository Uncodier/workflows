import { createClient } from '@supabase/supabase-js';
import { createHash } from 'node:crypto';
import { markOutreachUnverifiedActivity } from '../src/temporal/activities/outreachDeliveryActivities';
import { summarizeOutreachHistory } from '../src/temporal/utils/outreachHistory';

const mockFetch = jest.fn();
jest.mock('../src/temporal/services/apiService', () => ({}));
jest.mock('../src/lib/supabase/client', () => ({ get supabaseServiceRole() {
  return createClient('https://offline.invalid', 'offline', { global: { fetch: mockFetch } });
} }));

const request = { site_id: 's', conversation_id: 'c', message_id: 'm', attemptId: 'a' };
const original = { status: 'sending', outreach_delivery: { state: 'dispatching', attempt_id: 'a' }, outreach_deferred_until: 'later' };
function read(row: unknown) {
  mockFetch.mockReset().mockImplementationOnce(async (url, init) => {
    const q = new URL(url).searchParams;
    expect(init.method).toBe('GET');
    expect(q.get('conversations.site_id')).toBe('eq.s');
    expect(q.get('or')).toContain('dispatch_owner');
    return new Response(JSON.stringify([{ custom_data: row }]));
  });
}

test('terminal update preserves the attempted delivery, is tenant/owner scoped and compares the full fresh snapshot', async () => {
  read(original);
  mockFetch.mockImplementationOnce(async (url, init) => {
    const q = new URL(url).searchParams;
    expect(q.get('custom_data')).toBe(`eq.${JSON.stringify(original)}`);
    expect(q.get('conversation_id')).toBe('eq.c');
    expect(q.get('id')).toBe('eq.m');
    const data = JSON.parse(init.body).custom_data;
    expect(data).toMatchObject({ status: 'unverified', outreach_delivery: original.outreach_delivery });
    expect(data.outreach_deferred_until).toBeUndefined();
    return new Response(JSON.stringify([{ id: 'm' }]));
  });
  await expect(markOutreachUnverifiedActivity(request)).resolves.toBe(true);
});

test.each([{ ...original, status: 'sent' }, { ...original, outreach_delivery: { state: 'dispatching', attempt_id: 'other' } },
  { ...original, outreach_delivery: { state: 'sent', attempt_id: 'a' } }])('does not overwrite another decision', async row => {
  read(row);
  await expect(markOutreachUnverifiedActivity(request)).resolves.toBe(false);
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

test('only an exact receipt-only fingerprint may close a legacy receipt; CAS loss never overwrites new evidence', async () => {
  const row = { status: 'sending', external_message_id: 'e' };
  read(row);
  const receipt = { ...request, attemptId: undefined, receiptFingerprint: 'wrong' };
  await expect(markOutreachUnverifiedActivity(receipt)).resolves.toBe(false);
  expect(mockFetch).toHaveBeenCalledTimes(1);
  read(row);
  receipt.receiptFingerprint = createHash('sha256').update(JSON.stringify([null,null,null,'e',null,null,null,false])).digest('hex');
  mockFetch.mockResolvedValueOnce(new Response('[]'));
  await expect(markOutreachUnverifiedActivity(receipt)).resolves.toBe(false);
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

test('unverified without a marker blocks a new outreach proposal', () => {
  expect(summarizeOutreachHistory([{ id: 'm', role: 'assistant', created_at: '', custom_data: { status: 'unverified' } }])).toMatchObject({ uncertain: true, unanswered: 0 });
});