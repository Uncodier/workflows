import { loadColdOutreachBatch } from '../src/temporal/activities/coldOutreachBatch';

type Table = 'messages' | 'tasks' | 'conversations';
const mockRead = jest.fn();
const mockFrom = jest.fn((table: Table) => {
  const methods: unknown[][] = [];
  const query = {
    select: (...args: unknown[]) => { methods.push(['select', ...args]); return query; },
    eq: (...args: unknown[]) => { methods.push(['eq', ...args]); return query; },
    in: (...args: unknown[]) => { methods.push(['in', ...args]); return query; },
    order: (...args: unknown[]) => { methods.push(['order', ...args]); return query; },
    range: (from: number, to: number) => Promise.resolve(mockRead(table, from, to, methods)),
  };
  return query;
});

jest.mock('../src/lib/supabase/client', () => ({
  supabaseServiceRole: { from: (table: Table) => mockFrom(table) },
}));

const site = 'site-a';
const ids = ['lead-a', 'lead-b', 'lead-empty'];
const message = (id: string, leadId: string) => ({
  id, role: 'user', created_at: '2026-01-01T00:00:00Z', custom_data: null,
  conversations: { site_id: site, lead_id: leadId },
});
const task = (id: string, leadId: string) => ({ id, site_id: site, lead_id: leadId });
const identity = (id: string, leadId: string, channel = 'telegram') => ({
  id, site_id: site, lead_id: leadId, channel, custom_data: { chat_id: id },
});

beforeEach(() => {
  mockFrom.mockClear();
  mockRead.mockReset().mockReturnValue({ data: [], error: null });
});

it('pages all three site-scoped queries with stable orders and groups rows by lead across pages', async () => {
  const historyPage = Array.from({ length: 100 }, (_, i) => message(`message-${String(i).padStart(3, '0')}`, ids[0]));
  const taskPage = Array.from({ length: 100 }, (_, i) => task(`task-${String(i).padStart(3, '0')}`, ids[0]));
  const identityPage = Array.from({ length: 100 }, (_, i) => identity(`identity-${String(i).padStart(3, '0')}`, ids[0]));
  const rows = {
    messages: [...historyPage, { ...message('message-100', ids[1]), lead_id: ids[0] }],
    tasks: [...taskPage, task('task-100', ids[1])],
    conversations: [...identityPage, identity('identity-100', ids[1], 'messenger')],
  };
  mockRead.mockImplementation((table: Table, from: number, to: number) => ({
    data: rows[table].slice(from, to + 1), error: null,
  }));

  const result = await loadColdOutreachBatch(site, [...ids, ids[0]], ['email', 'telegram', 'messenger', 'telegram']);

  expect(result.histories.get(ids[0])?.map(row => row.id)).toEqual(historyPage.map(row => row.id));
  expect(result.histories.get(ids[1])).toEqual([{
    id: 'message-100', role: 'user', created_at: '2026-01-01T00:00:00Z', custom_data: null,
  }]);
  expect(result.blockedByTask).toEqual(new Set(ids.slice(0, 2)));
  expect(result.conversations.get(ids[0])).toEqual(identityPage);
  expect(result.conversations.get(ids[1])).toEqual([rows.conversations[100]]);
  expect(result.histories.has(ids[2])).toBe(false);
  expect(result.conversations.has(ids[2])).toBe(false);

  expect(mockFrom).toHaveBeenCalledTimes(6);
  const filters = (table: Table) => mockRead.mock.calls.filter(call => call[0] === table);
  for (const table of ['messages', 'tasks', 'conversations'] as const) {
    const calls = filters(table);
    expect(calls.map(([, from, to]) => [from, to])).toEqual([[0, 99], [100, 199]]);
    for (const [, , , methods] of calls) {
      const prefix = table === 'messages' ? 'conversations.' : '';
      expect(methods).toContainEqual(['eq', `${prefix}site_id`, site]);
      expect(methods).toContainEqual(['in', `${prefix}lead_id`, ids]);
      expect(methods.filter(([method]: string[]) => method === 'order')).toEqual([
        ...(table === 'messages' ? [['order', 'created_at', { ascending: true }]] : []),
        ['order', 'id', { ascending: true }],
      ]);
    }
  }
  expect(filters('messages')[0][3][0][1]).toContain('conversations!inner(site_id, lead_id)');
  expect(filters('tasks')[0][3]).toContainEqual(['eq', 'stage', 'awareness']);
  expect(filters('tasks')[0][3]).toContainEqual(['in', 'status', ['in_progress', 'in-progress']]);
  expect(filters('conversations')[0][3]).toContainEqual(['in', 'channel', ['telegram', 'messenger']]);
});

it('skips identity reads for direct channels and skips all reads for an empty batch', async () => {
  const empty = { histories: new Map(), blockedByTask: new Set(), conversations: new Map() };
  await expect(loadColdOutreachBatch(site, [], ['telegram'])).resolves.toEqual(empty);
  expect(mockFrom).not.toHaveBeenCalled();

  await expect(loadColdOutreachBatch(site, ids, ['email', 'whatsapp', 'sms', 'voice'])).resolves.toEqual(empty);
  expect(mockFrom.mock.calls).toEqual([['messages'], ['tasks']]);
});

it('allows up to 30 distinct IDs and rejects larger batches before making any reads', async () => {
  const atLimit = Array.from({ length: 30 }, (_, i) => `lead-${i}`);
  await expect(loadColdOutreachBatch(site, [...atLimit, 'too-many'], [])).rejects.toThrow('at most 30');
  expect(mockFrom).not.toHaveBeenCalled();
  await loadColdOutreachBatch(site, atLimit, []);
  expect(mockFrom.mock.calls).toEqual([['messages'], ['tasks']]);
});

it.each(['messages', 'tasks', 'conversations'] as const)('rejects a %s query error', async table => {
  mockRead.mockImplementation((name: Table) => name === table
    ? { data: null, error: { message: `${table} read failed` } }
    : { data: [], error: null });
  await expect(loadColdOutreachBatch(site, ids, ['telegram'])).rejects.toThrow(`${table} read failed`);
});

it('rejects a later page error rather than returning partial results', async () => {
  mockRead.mockImplementation((table: Table, from: number) => table !== 'messages'
    ? { data: [], error: null }
    : from === 0
      ? { data: Array.from({ length: 100 }, (_, i) => message(`message-${i}`, ids[0])), error: null }
      : { data: null, error: { message: 'second page failed' } });
  await expect(loadColdOutreachBatch(site, ids, [])).rejects.toThrow('second page failed');
});

it.each([
  ['missing', undefined],
  ['null', null],
  ['ambiguous', [{ site_id: site, lead_id: ids[0] }, { site_id: site, lead_id: ids[1] }]],
  ['missing lead', { site_id: site }],
  ['wrong site', { site_id: 'site-b', lead_id: ids[0] }],
  ['out of batch', { site_id: site, lead_id: 'other-lead' }],
])('rejects a %s history association rather than dropping the message', async (_label, association) => {
  mockRead.mockImplementation((table: Table) => ({
    data: table === 'messages' ? [{ ...message('message', ids[0]), conversations: association }] : [], error: null,
  }));
  await expect(loadColdOutreachBatch(site, ids, [])).rejects.toThrow('invalid conversation association');
});

it('rejects a missing page payload rather than treating it as empty', async () => {
  mockRead.mockReturnValue({ data: null, error: null });
  await expect(loadColdOutreachBatch(site, ids, [])).rejects.toThrow('invalid page response');
});

it.each(['tasks', 'conversations'] as const)('rejects an out-of-site %s row even if the query returns it', async table => {
  mockRead.mockImplementation((name: Table) => ({
    data: name === table ? [{ ...identity('foreign', ids[0]), site_id: 'site-b' }] : [], error: null,
  }));
  await expect(loadColdOutreachBatch(site, ids, ['telegram'])).rejects.toThrow('invalid');
});