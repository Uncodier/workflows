import { fetchOutreachHistory, getOutreachConfigurationActivity } from './outreachConfigurationActivity';
import { evaluateOutreachHistory } from '../utils/outreachHistory';
import type { OutreachActivityKey } from '../utils/outreachActivity';
import { getReachableOutreachChannels } from './outreachRecipientActivity';
import { hasOutreachRecipient } from '../utils/outreachRecipients';
import { loadColdOutreachBatch } from './coldOutreachBatch';

export async function selectOutreachLeads(params: {
  site_id: string;
  activity: OutreachActivityKey;
  page?: number;
  pageSize?: number;
  cursor?: { createdAt: string; id: string };
  effectiveChannels?: string[];
  waitMs: number;
}) {
  if (params.activity === 'invoices_due') throw new Error('Invoice reminders must select financial records, not prospecting leads');
  const config = await getOutreachConfigurationActivity({ site_id: params.site_id, activity_key: params.activity });
  const batched = params.activity === 'leads_initial_cold_outreach' && params.effectiveChannels !== undefined;
  const channels = batched ? config.availableChannels.filter(channel => params.effectiveChannels!.includes(channel)) : config.availableChannels;
  const pageSize = Math.min(Math.max(params.pageSize || 30, 1), config.dailyMessageLimit, batched ? 30 : Infinity);
  const page = Math.max(0, params.page || 0);
  const empty = { leads: [] as any[], totalCandidatesFound: 0, hasMorePages: false, pageSize, config,
    nextCursor: undefined as { createdAt: string; id: string } | undefined };
  if (!config.shouldExecute || (batched && !channels.length)) return { ...empty, ...(batched ? { totalCandidatesFound: undefined, candidatesScanned: 0 } : {}) };
  const { supabaseServiceRole } = await import('../../lib/supabase/client');
  const base = () => {
    let query = supabaseServiceRole.from('leads').select('*', { count: 'exact' })
      .eq('site_id', params.site_id).is('assignee_id', null)
      .in('status', params.activity === 'leads_initial_cold_outreach' ? ['new', 'contacted'] : ['new', 'contacted', 'qualified']);
    if (!config.allSegments) query = query.in('segment_id', config.segmentIds);
    if (params.cursor) {
      const createdAt = new Date(params.cursor.createdAt).toISOString();
      if (!/^[0-9a-f-]{36}$/i.test(params.cursor.id)) throw new Error('Invalid outreach pagination cursor');
      query = query.or(`created_at.gt.${createdAt},and(created_at.eq.${createdAt},id.gt.${params.cursor.id})`);
    }
    return query;
  };
  const offset = params.cursor ? 0 : page * pageSize;
  if (batched && page > 0 && !params.cursor) throw new Error('Missing cold outreach pagination cursor');
  const { data, count, error } = batched
    ? await supabaseServiceRole.rpc('cold_outreach_candidate_page', {
      p_site_id: params.site_id, p_segment_ids: config.allSegments ? null : config.segmentIds, p_channels: channels,
      // PostgreSQL timestamps retain microseconds: do not round-trip through JS Date.
      p_after_created_at: params.cursor?.createdAt ?? null, p_after_id: params.cursor?.id ?? null, p_page_size: pageSize,
    })
    : await base().order('created_at', { ascending: true }).order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);
  if (error) throw new Error(`Outreach lead selection failed: ${error.message}`);
  if (batched && !Array.isArray(data)) throw new Error('Cold outreach candidate query returned no page');
  const rows: any[] = batched ? (data || []).slice(0, pageSize) : data || [];
  const candidates = rows.filter(lead => !(lead.status === 'cold' || lead.metadata?.quarantined_cross_tenant === true || lead.unsubscribed
    || lead.metadata?.unsubscribed === true || lead.metadata?.do_not_contact === true));
  const batch = batched ? await loadColdOutreachBatch(params.site_id, candidates.map(lead => lead.id), channels) : undefined;
  const leads: any[] = [];
  for (const lead of candidates) {
    const messages = batch ? batch.histories.get(lead.id) || [] : await fetchOutreachHistory(params.site_id, lead.id);
    const history = evaluateOutreachHistory(messages, params.activity,
      config.maxUnansweredMessages, params.waitMs, Date.now(), Date.parse(lead.created_at) || 0,
      config.cooldownMode, config.cooldownPeriodDays);
    if (history.shouldMarkCold) {
      // Optimistic update preserves concurrent lead edits (including inbound status updates).
      let update = supabaseServiceRole.from('leads').update({ status: 'cold', updated_at: new Date().toISOString() })
        .eq('id', lead.id).eq('site_id', params.site_id).eq('status', lead.status);
      if (lead.updated_at) update = update.eq('updated_at', lead.updated_at);
      const { error: updateError } = await update;
      if (updateError) throw new Error(`Could not mark unanswered lead cold: ${updateError.message}`);
      continue;
    }
    if (!history.eligible || batch?.blockedByTask.has(lead.id)) continue;
    const reachableChannels = batch
      ? channels.filter(channel => hasOutreachRecipient(lead, channel, batch.conversations.get(lead.id), params.site_id))
      : await getReachableOutreachChannels(params.site_id, lead, channels);
    if (!reachableChannels.length) continue;
    // Only unfinished active tasks veto automatic cold outreach; completed first-touch
    // tasks must not prevent subsequent attempts to a never-replied contact.
    if (!batch && params.activity === 'leads_initial_cold_outreach') {
      const { data: tasks, error: tasksError } = await supabaseServiceRole.from('tasks').select('id, status')
        .eq('site_id', params.site_id).eq('lead_id', lead.id).eq('stage', 'awareness');
      if (tasksError) throw new Error(`Outreach tasks unavailable: ${tasksError.message}`);
      if (tasks?.some(task => ['in_progress', 'in-progress'].includes(task.status))) continue;
    }
    const stage = history.unanswered >= config.maxUnansweredMessages - 1 ? 'breakup'
      : history.unanswered === 0 ? 'reminder' : 'provide_value';
    leads.push({ ...lead, outreach_channels: reachableChannels, sequence_stage: stage,
      sequence_reason: 'configured_unanswered_sequence', outreach_unanswered_count: history.unanswered });
  }
  const last = rows[rows.length - 1];
  return { leads, totalCandidatesFound: batched ? undefined : count || 0,
    ...(batched ? { candidatesScanned: rows.length } : {}),
    hasMorePages: batched ? data.length > pageSize : offset + pageSize < (count || 0), pageSize, config,
    nextCursor: last ? { createdAt: last.created_at, id: last.id } : undefined };
}