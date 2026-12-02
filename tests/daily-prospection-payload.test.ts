jest.mock('../src/temporal/activities/siteLookupActivities', () => ({ getSiteActivity: jest.fn() }));
jest.mock('../src/temporal/activities/campaignActivities', () => ({ getSettingsActivity: jest.fn() }));
jest.mock('../src/temporal/activities/outreachConfigurationActivity', () => ({ getOutreachConfigurationActivity: jest.fn() }));
jest.mock('../src/temporal/activities/daily-prospection/leads', () => ({ getProspectionLeadsActivity: jest.fn() }));
jest.mock('../src/temporal/activities/daily-prospection/sales', () => ({ sendLeadsToSalesAgentActivity: jest.fn(), assignPriorityLeadsActivity: jest.fn() }));
jest.mock('../src/temporal/activities/daily-prospection/validate', () => ({}));
jest.mock('../src/temporal/activities/activityControlActivities', () => ({}));
jest.mock('../src/temporal/activities/cronMaintenanceActivities', () => ({}));
jest.mock('../src/temporal/activities/leadActivities', () => ({}));

import { dailyProspectionPageActivity, dailyProspectionRankActivity, dailyProspectionAssignActivity, dailyProspectionContextActivity,
  dailyProspectionConfigActivity } from '../src/temporal/activities/daily-prospection/bounded';
import { getSiteActivity } from '../src/temporal/activities/siteLookupActivities';
import { getSettingsActivity } from '../src/temporal/activities/campaignActivities';
import { getOutreachConfigurationActivity } from '../src/temporal/activities/outreachConfigurationActivity';
import { getProspectionLeadsActivity } from '../src/temporal/activities/daily-prospection/leads';
import { sendLeadsToSalesAgentActivity, assignPriorityLeadsActivity } from '../src/temporal/activities/daily-prospection/sales';

const huge = '\u0000'.repeat(2_100_000); // Expands six-fold when JSON-escaped.
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const leadIds = Array.from({ length: 30 }, (_, i) => `lead-${i}`);
const site_id = 'site';

it('projects config and settings locally, retaining only the decision and site context', async () => {
  (getOutreachConfigurationActivity as jest.Mock).mockResolvedValue({ shouldExecute: true, dailyMessageLimit: 400, channelAccounts: huge });
  (getSiteActivity as jest.Mock).mockResolvedValue({ success: true, site: { description: huge, name: huge, url: huge, user_id: 'owner' } });
  (getSettingsActivity as jest.Mock).mockResolvedValue({ success: true, settings: { channels: huge, activities: { assign_leads_to_team: { status: 'active' } } } });
  expect(await dailyProspectionConfigActivity(site_id)).toEqual({ shouldExecute: true, reason: '', dailyMessageLimit: 400 });
  const context = await dailyProspectionContextActivity(site_id);
  expect(context.assignLeadsEnabled).toBe(true);
  expect(bytes(context)).toBeLessThan(8192);
});

it('projects a full page before returning it and preserves keyset precision and eligibility', async () => {
  const nextCursor = { id: 'last', createdAt: '2026-10-01T00:00:00.123456Z' };
  (getProspectionLeadsActivity as jest.Mock).mockResolvedValue({ success: true, nextCursor, hasMorePages: true, candidatesScanned: 30,
    leads: leadIds.map(id => ({ id, name: huge, email: huge, phone: huge, company: { name: huge, enrichment: huge }, metadata: huge,
      outreach_channels: ['email', 'linkedin'], sequence_stage: 'provide_value', outreach_unanswered_count: 2 })) });
  const page = await dailyProspectionPageActivity({ site_id });
  expect(page).toMatchObject({ nextCursor, hasMorePages: true, candidatesScanned: 30 });
  expect(page.leads[0]).toMatchObject({ id: leadIds[0], sequence_stage: 'provide_value', outreach_unanswered_count: 2, outreach_channels: ['email', 'linkedin'] });
  expect(page.leads[0]).not.toHaveProperty('metadata');
  expect(bytes(page)).toBeLessThan(256 * 1024);
});

it('filters, deduplicates and bounds rank and assignment results before either can enter history', async () => {
  const selected = [...leadIds, 'outside', ...leadIds];
  const accounts = selected.map(lead_id => ({ lead_id, recommended_assignee_id: 'person', recommended_assignee_name: huge,
    assignment_reasoning: huge, account_value: huge, company: huge, secret: huge }));
  (sendLeadsToSalesAgentActivity as jest.Mock).mockResolvedValue({ success: true, selectedLeads: selected,
    response: { raw: huge, important_accounts: accounts, contact_recommendations: accounts.map(r => ({ ...r, contact_strategy: huge })),
      priority_leads: accounts.map(r => ({ primary_lead_id: r.lead_id, priority_score: 42, raw: huge })) } });
  const rank = await dailyProspectionRankActivity({ site_id, leadIds });
  expect(rank.success).toBe(true);
  if (!rank.success) throw new Error('rank failed');
  expect(rank.selectedLeads).toEqual(leadIds);
  expect(rank.response.important_accounts.map(r => r.lead_id)).toEqual(leadIds);
  expect(rank.response).not.toHaveProperty('raw');
  expect(bytes(rank)).toBeLessThan(512 * 1024);
  (assignPriorityLeadsActivity as jest.Mock).mockResolvedValue({ success: true, assignedLeads: [{ lead_id: 'lead-0', updated_lead: huge }],
    notificationResults: [{ lead_id: 'lead-0', success: true, response: huge }] });
  const assignment = await dailyProspectionAssignActivity({ site_id, salesAgentResponse: rank.response });
  expect(bytes(assignment)).toBeLessThan(256);
  expect(assignment.assignedLeads).toEqual([{ lead_id: 'lead-0' }]);
  await expect(dailyProspectionRankActivity({ site_id, leadIds: [...leadIds, 'extra'] })).rejects.toThrow('batch size');
});

it('preserves fatal ranking errors outside the diagnostic sample and bounds thrown page failures', async () => {
  (sendLeadsToSalesAgentActivity as jest.Mock).mockResolvedValue({ success: false, error: `${huge} HTTP_414` });
  const failure = await dailyProspectionRankActivity({ site_id, leadIds });
  expect(failure).toMatchObject({ success: false, critical: true });
  expect(bytes(failure)).toBeLessThan(2048);
  (getProspectionLeadsActivity as jest.Mock).mockRejectedValue(new Error(huge));
  await expect(dailyProspectionPageActivity({ site_id })).rejects.toHaveProperty('message', huge.slice(0, 256));
});