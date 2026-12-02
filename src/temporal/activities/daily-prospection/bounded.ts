import { getSiteActivity } from '../siteLookupActivities';
import { getSettingsActivity } from '../campaignActivities';
import { getOutreachConfigurationActivity } from '../outreachConfigurationActivity';
import { getProspectionLeadsActivity, updateLeadProspectionStatusActivity } from './leads';
import { validateWorkflowConfigActivity } from '../activityControlActivities';
import { validateAndCleanStuckCronStatusActivity } from '../cronMaintenanceActivities';
import { countPendingMessagesActivity, startLeadFollowUpWorkflowActivity } from '../leadActivities';
import { validateCommunicationChannelsActivity } from './validate';
import { assignPriorityLeadsActivity, sendLeadsToSalesAgentActivity } from './sales';
import { candidate, channels, compactRanking, criticalSalesError, id, RANK_BATCH, text } from './payload';

// Project INSIDE the activity, before the Temporal data converter sees the result.
// Legacy activities remain registered for running workflows and pending retries.
async function boundedFailure<T>(work: Promise<T>): Promise<T> {
  try { return await work; } catch (error) {
    // Upstream errors can contain a complete response body. Do not serialize it as a failure/cause either.
    throw new Error(text(error instanceof Error ? error.message : error) || 'Prospection lookup failed');
  }
}

export async function dailyProspectionCronCheckActivity(...args: Parameters<typeof validateAndCleanStuckCronStatusActivity>) {
  const r = await validateAndCleanStuckCronStatusActivity(...args);
  return { reason: text(r.reason), wasStuck: r.wasStuck, hoursStuck: r.hoursStuck, canProceed: r.canProceed };
}

export async function dailyProspectionGateActivity(...args: Parameters<typeof validateWorkflowConfigActivity>) {
  const r = await validateWorkflowConfigActivity(...args);
  return { shouldExecute: r.shouldExecute, reason: text(r.reason), activityStatus: text(r.activityStatus) };
}

export async function dailyProspectionPendingActivity(params: Parameters<typeof countPendingMessagesActivity>[0]) {
  const r = await countPendingMessagesActivity(params);
  return { success: r.success, count: r.count, error: text(r.error) };
}

export async function dailyProspectionStartFollowUpActivity(params: Parameters<typeof startLeadFollowUpWorkflowActivity>[0]) {
  const r = await startLeadFollowUpWorkflowActivity(params);
  return { success: r.success, workflowId: r.workflowId, error: text(r.error) };
}

export async function dailyProspectionStatusActivity(params: Parameters<typeof updateLeadProspectionStatusActivity>[0]) {
  const r = await updateLeadProspectionStatusActivity(params);
  return { success: r.success, error: text(r.error) };
}

export async function dailyProspectionConfigActivity(site: string) {
  const config = await boundedFailure(getOutreachConfigurationActivity({ site_id: site, activity_key: 'leads_initial_cold_outreach' }));
  return { shouldExecute: config.shouldExecute, dailyMessageLimit: Number.isInteger(config.dailyMessageLimit) ? config.dailyMessageLimit : 0,
    reason: text(config.reason) };
}

export async function dailyProspectionContextActivity(siteId: string) {
  const result = await getSiteActivity(siteId);
  if (!result.success || !result.site) throw new Error(`Failed to get site information: ${text(result.error)}`);
  const { name, url, user_id } = result.site;
  const settings = await getSettingsActivity(siteId);
  return { site: { name: text(name), url: text(url, 512), user_id: id(user_id) },
    assignLeadsEnabled: settings.success && settings.settings?.activities?.assign_leads_to_team?.status === 'active' };
}

export async function dailyProspectionChannelsActivity(params: Parameters<typeof validateCommunicationChannelsActivity>[0]) {
  const r = await validateCommunicationChannelsActivity(params);
  return { success: r.success, hasEmailChannel: r.hasEmailChannel, hasWhatsappChannel: r.hasWhatsappChannel,
    hasAnyChannel: r.hasAnyChannel, availableChannels: channels(r.availableChannels), error: text(r.error) };
}

export async function dailyProspectionPageActivity(params: Parameters<typeof getProspectionLeadsActivity>[0]) {
  const page = await boundedFailure(getProspectionLeadsActivity({ ...params, pageSize: 30 }));
  if (page.leads.length > 30) throw new Error('Unexpected prospection page size');
  return { success: page.success, leads: page.leads.map(candidate), error: text(page.error), hasMorePages: page.hasMorePages,
    candidatesScanned: page.candidatesScanned, totalCandidatesFound: page.totalCandidatesFound,
    nextCursor: page.nextCursor && { id: id(page.nextCursor.id), createdAt: id(page.nextCursor.createdAt) } };
}

export async function dailyProspectionRankActivity(params: {
  site_id: string; leadIds: string[]; userId?: string; additionalData?: Record<string, unknown>;
}) {
  if (params.leadIds.length > RANK_BATCH) throw new Error('Unexpected prospection ranking batch size');
  const result = await sendLeadsToSalesAgentActivity({ ...params, leads: params.leadIds.map(value => ({ id: id(value) })) });
  if (!result.success) return { success: false as const, critical: criticalSalesError(result.error || ''), error: text(result.error) };
  return { success: true as const, ...compactRanking(params.leadIds, result.selectedLeads, result.response) };
}

export async function dailyProspectionAssignActivity(params: Parameters<typeof assignPriorityLeadsActivity>[0]) {
  const r = await assignPriorityLeadsActivity(params);
  return { success: r.success, error: text(r.error), assignedLeads: r.assignedLeads.map(row => ({ lead_id: id(row.lead_id) })),
    notificationResults: r.notificationResults.map(row => ({ lead_id: id(row.lead_id), success: row.success === true })) };
}