import type { OutreachMessage } from '../utils/outreachHistory';

const MAX_LEAD_IDS = 30;
const PAGE_SIZE = 100;
const DIRECT_CHANNELS = new Set(['email', 'whatsapp', 'sms', 'voice']);

async function readPages<Row>(
  label: string,
  read: (from: number, to: number) => PromiseLike<{ data: Row[] | null; error: { message: string } | null }>,
  consume: (row: Row) => void,
): Promise<void> {
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await read(offset, offset + PAGE_SIZE - 1);
    if (error) throw new Error(`${label} unavailable: ${error.message}`);
    if (!Array.isArray(data)) throw new Error(`${label} unavailable: invalid page response`);
    for (const row of data) consume(row);
    if (data.length < PAGE_SIZE) return;
  }
}

function addToGroup<Row>(groups: Map<string, Row[]>, leadId: string, row: Row): void {
  const group = groups.get(leadId);
  if (group) group.push(row);
  else groups.set(leadId, [row]);
}

/** Hydrate one candidate page. A failed read must never look like an empty history or task list. */
export async function loadColdOutreachBatch(siteId: string, leadIds: string[], channels: string[]): Promise<{
  histories: Map<string, OutreachMessage[]>;
  blockedByTask: Set<string>;
  conversations: Map<string, any[]>;
}> {
  const requested = new Set(leadIds);
  if (requested.size > MAX_LEAD_IDS) throw new Error(`Cold outreach batches support at most ${MAX_LEAD_IDS} lead IDs`);

  const histories = new Map<string, OutreachMessage[]>();
  const blockedByTask = new Set<string>();
  const conversations = new Map<string, any[]>();
  if (!requested.size) return { histories, blockedByTask, conversations };

  const ids = [...requested];
  const externalChannels = [...new Set(channels.filter(channel => !DIRECT_CHANNELS.has(channel)))];
  const { supabaseServiceRole: db } = await import('../../lib/supabase/client');

  await Promise.all([
    readPages('Outreach history', (from, to) => db.from('messages')
      .select('id, role, created_at, custom_data, conversations!inner(site_id, lead_id)')
      .eq('conversations.site_id', siteId).in('conversations.lead_id', ids)
      .order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, to), row => {
      // The message's own lead_id may be unset. Only the owning conversation is authoritative.
      const parent: unknown = row?.conversations;
      if (!parent || typeof parent !== 'object' || Array.isArray(parent)
        || !('site_id' in parent) || parent.site_id !== siteId
        || !('lead_id' in parent) || typeof parent.lead_id !== 'string' || !requested.has(parent.lead_id)) {
        throw new Error('Outreach history unavailable: invalid conversation association');
      }
      const { id, role, created_at, custom_data } = row;
      addToGroup(histories, parent.lead_id, { id, role, created_at, custom_data });
    }),
    readPages('Outreach tasks', (from, to) => db.from('tasks').select('id, site_id, lead_id')
      .eq('site_id', siteId).in('lead_id', ids).eq('stage', 'awareness')
      // Match the active-task veto; pending and completed tasks do not block outreach.
      .in('status', ['in_progress', 'in-progress'])
      .order('id', { ascending: true }).range(from, to), row => {
      if (row?.site_id !== siteId || !requested.has(row.lead_id)) {
        throw new Error('Outreach tasks unavailable: invalid task association');
      }
      blockedByTask.add(row.lead_id);
    }),
    externalChannels.length ? readPages('Outreach conversation identities', (from, to) => db.from('conversations')
      .select('id, site_id, lead_id, channel, custom_data')
      .eq('site_id', siteId).in('lead_id', ids).in('channel', externalChannels)
      .order('id', { ascending: true }).range(from, to), row => {
      if (row?.site_id !== siteId || !requested.has(row.lead_id) || !externalChannels.includes(row.channel)) {
        throw new Error('Outreach conversation identities unavailable: invalid conversation association');
      }
      addToGroup(conversations, row.lead_id, row);
    }) : undefined,
  ]);

  return { histories, blockedByTask, conversations };
}