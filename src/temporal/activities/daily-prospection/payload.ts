// Pure helpers shared with the workflow isolate. Limits are in UTF-16 units;
// even JSON-escaped worst-case strings in a batch stay well below 2 MiB.
export const RANK_BATCH = 30;
export const SAMPLE = 12;
export const text = (value: unknown, limit = 256) => typeof value === 'string' ? value.slice(0, limit) : '';
export const criticalSalesError = (value: string) => /414|Request-URI Too Large|<html>|cloudflare|Server returned HTML error page/.test(value);

// Never truncate an identifier (including a pagination cursor) into a different one.
export function id(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 256) throw new Error('Invalid prospection identifier');
  return value;
}

export function channels(values: string[] | undefined) {
  if (!values) return undefined;
  if (values.length > 32 || values.some(v => typeof v !== 'string' || v.length > 64)) throw new Error('Invalid prospection channels');
  return values;
}

export function candidate(row: Record<string, any>) {
  return {
    id: id(row.id), name: text(row.name), email: text(typeof row.email === 'string' ? row.email.trim() : '', 320),
    phone: text(typeof row.phone === 'string' ? row.phone.trim() : '', 64),
    company: text(typeof row.company === 'string' ? row.company : row.company?.name ?? row.company_name),
    outreach_channels: channels(row.outreach_channels), sequence_stage: text(row.sequence_stage, 32),
    outreach_unanswered_count: typeof row.outreach_unanswered_count === 'number' ? row.outreach_unanswered_count : undefined,
  };
}

export function compactRanking(ids: string[], selected: unknown, response: any) {
  const eligible = new Set(ids);
  const rows = (value: unknown): any[] => Array.isArray(value) ? value : [];
  // Keep at most one recommendation per eligible lead in each list.
  function project(list: unknown, key: string, convert: (row: any) => any) {
    const seen = new Set<string>();
    return rows(list).flatMap(row => {
      const leadId = row?.[key];
      if (!eligible.has(leadId) || seen.has(leadId)) return [];
      const dto = convert(row);
      if (!dto) return [];
      seen.add(leadId);
      return [dto];
    });
  }
  return {
    selectedLeads: [...new Set(rows(selected).map(r => typeof r === 'string' ? r : r?.id || r?.lead_id).filter(v => eligible.has(v)))],
    response: {
      important_accounts: project(response?.important_accounts, 'lead_id', r =>
        typeof r.recommended_assignee_id === 'string' && r.recommended_assignee_id.length > 0 && r.recommended_assignee_id.length <= 256 ? {
          lead_id: r.lead_id, recommended_assignee_id: r.recommended_assignee_id,
          recommended_assignee_name: text(r.recommended_assignee_name), company: text(r.company),
          account_value: typeof r.account_value === 'number' ? r.account_value : text(r.account_value), assignment_reasoning: text(r.assignment_reasoning),
        } : null),
      contact_recommendations: project(response?.contact_recommendations, 'lead_id', r => ({
        lead_id: r.lead_id, key_talking_points: text(r.key_talking_points), urgency: text(r.urgency, 32), contact_strategy: text(r.contact_strategy),
      })),
      priority_leads: project(response?.priority_leads, 'primary_lead_id', r => ({
        primary_lead_id: r.primary_lead_id, priority_score: typeof r.priority_score === 'number' ? r.priority_score : text(r.priority_score, 32),
      })),
    },
  };
}