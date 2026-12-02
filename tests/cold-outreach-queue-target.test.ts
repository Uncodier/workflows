const mockActivities = {
  dailyProspectionConfigActivity: jest.fn(), dailyProspectionChannelsActivity: jest.fn(), dailyProspectionContextActivity: jest.fn(),
  dailyProspectionPageActivity: jest.fn(), dailyProspectionRankActivity: jest.fn(), dailyProspectionAssignActivity: jest.fn(),
  dailyProspectionCronCheckActivity: jest.fn(), dailyProspectionGateActivity: jest.fn(), dailyProspectionPendingActivity: jest.fn(),
  dailyProspectionStartFollowUpActivity: jest.fn(),
  validateAndCleanStuckCronStatusActivity: jest.fn(), validateWorkflowConfigActivity: jest.fn(),
  getOutreachConfigurationActivity: jest.fn(), logWorkflowExecutionActivity: jest.fn(),
  saveCronStatusActivity: jest.fn(), validateCommunicationChannelsActivity: jest.fn(),
  getSiteActivity: jest.fn(), getSettingsActivity: jest.fn(), getProspectionLeadsActivity: jest.fn(),
  sendLeadsToSalesAgentActivity: jest.fn(), assignPriorityLeadsActivity: jest.fn(),
  countPendingMessagesActivity: jest.fn(), startLeadFollowUpWorkflowActivity: jest.fn(),
};
const mockPatched = jest.fn();
jest.mock('@temporalio/workflow', () => ({
  proxyActivities: () => mockActivities,
  patched: (id: string) => mockPatched(id),
  upsertSearchAttributes: jest.fn(),
  workflowInfo: () => ({ workflowId: 'prospection', runId: 'run' }),
}));

import { dailyProspectionWorkflow } from '../src/temporal/workflows/dailyProspectionWorkflow';

const leads = (first: number, count: number) => Array.from({ length: count }, (_, i) => ({
  id: `lead-${first + i}`, email: `lead-${first + i}@example.com`, outreach_channels: ['email'],
}));
const cursor = (id: number) => ({ createdAt: '2026-11-20T00:00:00Z', id: `lead-${id}` });
const page = (first: number, count: number, hasMorePages: boolean) => ({
  success: true, leads: leads(first, count), hasMorePages, nextCursor: cursor(first + count - 1),
});

describe('cold outreach queue target', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    // This suite describes the command/DTO contract recorded before bounded I/O.
    mockPatched.mockImplementation(id => id !== 'daily-prospection-bounded-io-v1');
    mockActivities.validateAndCleanStuckCronStatusActivity.mockResolvedValue({ canProceed: true });
    mockActivities.validateWorkflowConfigActivity.mockResolvedValue({ shouldExecute: true });
    mockActivities.getOutreachConfigurationActivity.mockResolvedValue({ shouldExecute: true, dailyMessageLimit: 100 });
    mockActivities.validateCommunicationChannelsActivity.mockResolvedValue({ success: true, hasAnyChannel: true, hasEmailChannel: true });
    mockActivities.getSiteActivity.mockResolvedValue({ success: true, site: { name: 'Example', user_id: 'owner' } });
    mockActivities.getSettingsActivity.mockResolvedValue({ success: true, settings: {} });
    mockActivities.getProspectionLeadsActivity.mockImplementation(async ({ page: index }) => page(index * 30 + 1, 30, true));
    mockActivities.sendLeadsToSalesAgentActivity.mockResolvedValue({ success: true, selectedLeads: ['lead-28', 'lead-28', 'other-site'] });
    mockActivities.countPendingMessagesActivity.mockResolvedValue({ success: true, count: 0 });
    mockActivities.startLeadFollowUpWorkflowActivity.mockImplementation(async ({ lead_id }) => ({ success: true, workflowId: lead_id }));
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([false, true])('bounds ranking commands, logs and results while preserving counters (throttled=%s)', async throttled => {
    mockPatched.mockReturnValue(true);
    mockActivities.dailyProspectionCronCheckActivity.mockResolvedValue({ canProceed: true });
    mockActivities.dailyProspectionGateActivity.mockResolvedValue({ shouldExecute: true });
    mockActivities.dailyProspectionConfigActivity.mockResolvedValue({ shouldExecute: true, dailyMessageLimit: 120 });
    mockActivities.dailyProspectionChannelsActivity.mockResolvedValue({ success: true, hasAnyChannel: true, availableChannels: ['email'] });
    mockActivities.dailyProspectionContextActivity.mockResolvedValue({ site: { name: 'Example', user_id: 'owner' }, assignLeadsEnabled: true });
    mockActivities.dailyProspectionPageActivity.mockImplementation(async ({ page: n }) => ({
      ...page(n * 30 + 1, 30, true), ...(n < 20 ? { leads: [] } : {}), candidatesScanned: 30,
    }));
    mockActivities.dailyProspectionRankActivity.mockImplementation(async ({ leadIds }) => ({ success: true,
      selectedLeads: [...leadIds].reverse(), response: { important_accounts: [{ lead_id: leadIds[0] }] },
    }));
    mockActivities.dailyProspectionAssignActivity.mockImplementation(async ({ salesAgentResponse }) => ({ success: true,
      assignedLeads: salesAgentResponse.important_accounts, notificationResults: [],
    }));
    mockActivities.dailyProspectionPendingActivity.mockResolvedValue({ success: true, count: throttled ? 100 : 0 });
    mockActivities.dailyProspectionStartFollowUpActivity.mockResolvedValue({ success: true });
    const result = await dailyProspectionWorkflow({ site_id: 'site', additionalData: { blob: 'x'.repeat(2_100_000) } });
    const ranks = mockActivities.dailyProspectionRankActivity.mock.calls.map(([r]) => r);
    expect(ranks).toHaveLength(4);
    expect(ranks.every(r => r.leadIds.length === 30 && r.leadIds.every((v: unknown) => typeof v === 'string') && !r.leads)).toBe(true);
    expect(mockActivities.sendLeadsToSalesAgentActivity).not.toHaveBeenCalled();
    expect(result.outreachQueue?.started).toBe(throttled ? 0 : 120);
    const started = mockActivities.dailyProspectionStartFollowUpActivity.mock.calls.map(([r]) => r.lead_id);
    expect(started).not.toContain(ranks[0].leadIds[0]);
    if (!throttled) expect(started[0]).toBe(ranks[0].leadIds[29]);
    expect(result.detailCounts).toMatchObject({ assignedLeads: 4, selectedLeads: 120, followUpResults: started.length });
    expect(result.paginationInfo?.paginationLog.length).toBeLessThanOrEqual(12);
    expect(result.selectedLeads?.length).toBeLessThanOrEqual(12);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(32_768);
    const logs = mockActivities.logWorkflowExecutionActivity.mock.calls.map(([r]) => r);
    expect(logs[logs.length - 1].output).toEqual(result);
    expect(logs.every(log => Buffer.byteLength(JSON.stringify(log)) < 32_768 && !log.input.additionalData)).toBe(true);
  });

  it('searches past 30 and fills the configured queue without counting duplicate or out-of-scope suggestions', async () => {
    const result = await dailyProspectionWorkflow({ site_id: 'site', minLeadsRequired: 30 });
    expect(result.outreachQueue).toEqual({ target: 100, started: 100, shortfall: 0 });
    expect(mockActivities.getProspectionLeadsActivity).toHaveBeenCalledTimes(4);
    const started = mockActivities.startLeadFollowUpWorkflowActivity.mock.calls.map(([req]) => req.lead_id);
    expect(started[0]).toBe('lead-28');
    expect(new Set(started).size).toBe(100);
    expect(started).not.toContain('other-site');
    expect(mockActivities.dailyProspectionPageActivity).not.toHaveBeenCalled();
    expect(mockActivities.sendLeadsToSalesAgentActivity.mock.calls[0][0].leads).toHaveLength(120);
    expect(result.detailCounts).toBeUndefined();
  });

  it('continues from the last cursor when human assignment and start failures consume the first pool', async () => {
    mockActivities.getOutreachConfigurationActivity.mockResolvedValue({ shouldExecute: true, dailyMessageLimit: 2 });
    mockActivities.getSettingsActivity.mockResolvedValue({ success: true, settings: { activities: { assign_leads_to_team: { status: 'active' } } } });
    mockActivities.assignPriorityLeadsActivity.mockResolvedValue({ success: true, assignedLeads: [{ id: 'lead-1' }] });
    mockActivities.getProspectionLeadsActivity.mockResolvedValueOnce(page(1, 2, true)).mockResolvedValueOnce(page(3, 2, false));
    mockActivities.startLeadFollowUpWorkflowActivity.mockResolvedValueOnce({ success: false, error: 'start failed' });
    const result = await dailyProspectionWorkflow({ site_id: 'site' });
    expect(result.outreachQueue).toEqual({ target: 2, started: 2, shortfall: 0 });
    expect(mockActivities.getProspectionLeadsActivity).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, outreach_cursor: cursor(2) }));
    expect(mockActivities.startLeadFollowUpWorkflowActivity.mock.calls.map(([req]) => req.lead_id)).toEqual(['lead-2', 'lead-3', 'lead-4']);
  });

  it('uses validated channels on every page and reports scanned candidates across refills, not a DB total', async () => {
    mockActivities.getOutreachConfigurationActivity.mockResolvedValue({
      shouldExecute: true, dailyMessageLimit: 2, availableChannels: ['email', 'whatsapp'],
    });
    mockActivities.validateCommunicationChannelsActivity.mockResolvedValue({
      success: true, hasAnyChannel: true, hasEmailChannel: true, hasWhatsappChannel: false, availableChannels: ['email'],
    });
    mockActivities.getProspectionLeadsActivity
      .mockResolvedValueOnce({ ...page(1, 2, true), leads: [], candidatesScanned: 2 })
      .mockResolvedValueOnce({ ...page(3, 2, true), candidatesScanned: 2 })
      .mockResolvedValueOnce({ ...page(5, 2, false), leads: [leads(5, 1)[0], { id: 'lead-6' }], candidatesScanned: 2 });
    mockActivities.startLeadFollowUpWorkflowActivity.mockResolvedValueOnce({ success: false, error: 'start failed' });

    const result = await dailyProspectionWorkflow({ site_id: 'site' });

    expect(mockActivities.getProspectionLeadsActivity.mock.calls.map(([request]) => request)).toEqual([
      expect.objectContaining({ page: 0, outreach_channels: ['email'] }),
      expect.objectContaining({ page: 1, outreach_channels: ['email'], outreach_cursor: cursor(2) }),
      expect.objectContaining({ page: 2, outreach_channels: ['email'], outreach_cursor: cursor(4) }),
    ]);
    expect(result.outreachQueue).toEqual({ target: 2, started: 2, shortfall: 0 });
    expect(result.paginationInfo).toMatchObject({ totalPagesSearched: 3, candidatesScanned: 6 });
    expect(result.paginationInfo?.paginationLog).toContainEqual(expect.stringContaining('Page 2: Scanned 2 candidates.'));
    expect(result.prospectionCriteria).toMatchObject({ pagesSearched: 3 });
    expect(result.prospectionCriteria).not.toHaveProperty('totalCandidatesInDB');
    expect(result.channelFilteringInfo?.leadsFilteredOut).toBe(1);
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Total candidates in DB'));
  });

  it('reports zero scanned on an empty optimized page without claiming zero candidates in the DB', async () => {
    mockActivities.validateCommunicationChannelsActivity.mockResolvedValue({
      success: true, hasAnyChannel: true, hasEmailChannel: true, availableChannels: ['email'],
    });
    mockActivities.getProspectionLeadsActivity.mockResolvedValueOnce({ success: true, leads: [], candidatesScanned: 0 });

    const result = await dailyProspectionWorkflow({ site_id: 'site' });

    expect(result.paginationInfo).toMatchObject({ totalPagesSearched: 1, candidatesScanned: 0 });
    expect(result.prospectionCriteria).not.toHaveProperty('totalCandidatesInDB');
    expect(result.channelFilteringInfo?.leadsFilteredOut).toBe(0);
  });

  it.each(['cold-outreach-effective-channels-v1', 'outreach-activity-configuration-v1'])(
    'preserves legacy selection and counted reporting without %s', async (missingPatch) => {
      mockPatched.mockImplementation(id => id !== missingPatch && id !== 'daily-prospection-bounded-io-v1');
      mockActivities.validateCommunicationChannelsActivity.mockResolvedValue({
        success: true, hasAnyChannel: true, hasEmailChannel: true, availableChannels: ['email'],
      });
      mockActivities.getProspectionLeadsActivity.mockResolvedValueOnce({ ...page(1, 2, false), totalCandidatesFound: 8 });

      const result = await dailyProspectionWorkflow({ site_id: 'site' });

      expect(mockActivities.getProspectionLeadsActivity).toHaveBeenCalledTimes(1);
      expect(mockActivities.getProspectionLeadsActivity.mock.calls[0][0]).not.toHaveProperty('outreach_channels');
      expect(result.prospectionCriteria).toMatchObject({ totalCandidatesInDB: 8 });
      expect(result.paginationInfo).not.toHaveProperty('candidatesScanned');
      expect(result.channelFilteringInfo?.leadsFilteredOut).toBe(6);
    },
  );

  it('reports a shortfall when the eligible audience runs out', async () => {
    mockActivities.getProspectionLeadsActivity.mockResolvedValueOnce(page(1, 5, false));
    const result = await dailyProspectionWorkflow({ site_id: 'site' });
    expect(result.outreachQueue).toEqual({ target: 100, started: 5, shortfall: 95, reason: 'no_more_pages' });
  });

  it('scans past ten pages even when earlier batches have no reachable contacts', async () => {
    mockActivities.getOutreachConfigurationActivity.mockResolvedValue({ shouldExecute: true, dailyMessageLimit: 2 });
    mockActivities.getProspectionLeadsActivity.mockImplementation(async ({ page: index }) => index < 12
      ? { ...page(index + 1, 1, true), leads: [] }
      : page(13, 2, true));
    const result = await dailyProspectionWorkflow({ site_id: 'site' });
    expect(result.outreachQueue).toEqual({ target: 2, started: 2, shortfall: 0 });
    expect(result.paginationInfo).toMatchObject({ totalPagesSearched: 13, maxPagesConfigured: null });
    expect(mockActivities.getProspectionLeadsActivity).toHaveBeenLastCalledWith(expect.objectContaining({ page: 12, outreach_cursor: cursor(12) }));
  });

  it('continues past page ten to replace failed starts', async () => {
    mockActivities.getOutreachConfigurationActivity.mockResolvedValue({ shouldExecute: true, dailyMessageLimit: 2 });
    mockActivities.getProspectionLeadsActivity.mockImplementation(async ({ page: index }) => index === 0
      ? page(1, 2, true)
      : index < 11 ? { ...page(index + 2, 1, true), leads: [] } : page(13, 1, false));
    mockActivities.startLeadFollowUpWorkflowActivity.mockResolvedValueOnce({ success: false, error: 'start failed' });
    const result = await dailyProspectionWorkflow({ site_id: 'site' });
    expect(result.outreachQueue).toEqual({ target: 2, started: 2, shortfall: 0 });
    expect(result.paginationInfo).toMatchObject({ totalPagesSearched: 12, stoppedReason: 'no_more_pages' });
  });

  it.each(['missing', 'repeated'])('fails rather than looping when the cursor is %s', async (kind) => {
    mockActivities.getProspectionLeadsActivity
      .mockResolvedValueOnce({ ...page(1, 1, true), leads: [] })
      .mockResolvedValueOnce({ ...page(1, 1, true), nextCursor: kind === 'repeated' ? cursor(1) : undefined });
    await expect(dailyProspectionWorkflow({ site_id: 'site' })).rejects.toThrow('Outreach pagination cursor did not advance on page 1');
    expect(mockActivities.getProspectionLeadsActivity).toHaveBeenCalledTimes(2);
  });

  it('retains the historical default cap when replaying before the scan patch', async () => {
    mockPatched.mockImplementation(id => !['daily-prospection-bounded-io-v1', 'cold-outreach-scan-until-exhausted-v1'].includes(id));
    mockActivities.getProspectionLeadsActivity.mockImplementation(async ({ page: index }) => ({ ...page(index + 1, 1, true), leads: [] }));
    const result = await dailyProspectionWorkflow({ site_id: 'site' });
    expect(result.outreachQueue).toMatchObject({ reason: 'max_pages_reached' });
    expect(mockActivities.getProspectionLeadsActivity).toHaveBeenCalledTimes(10);
  });

  it('honors explicit run and search safety limits', async () => {
    const result = await dailyProspectionWorkflow({ site_id: 'site', maxLeads: 70, maxPages: 1 });
    expect(result.outreachQueue).toEqual({ target: 70, started: 30, shortfall: 40, reason: 'max_pages_reached' });
    expect(mockActivities.getProspectionLeadsActivity).toHaveBeenCalledTimes(1);
  });

  it('reports queue throttling without generating more work', async () => {
    mockActivities.countPendingMessagesActivity.mockResolvedValue({ success: true, count: 100 });
    const result = await dailyProspectionWorkflow({ site_id: 'site' });
    expect(result.outreachQueue).toEqual({ target: 100, started: 0, shortfall: 100, reason: 'queue_throttled' });
    expect(mockActivities.startLeadFollowUpWorkflowActivity).not.toHaveBeenCalled();
  });

  it('keeps the old activity sequence for histories without the patch', async () => {
    mockPatched.mockImplementation(id => !['daily-prospection-bounded-io-v1', 'cold-outreach-fill-configured-batch-v1'].includes(id));
    const result = await dailyProspectionWorkflow({ site_id: 'site' });
    expect(result.outreachQueue).toBeUndefined();
    expect(mockActivities.getProspectionLeadsActivity).toHaveBeenCalledTimes(1);
    expect(mockActivities.startLeadFollowUpWorkflowActivity).toHaveBeenCalledTimes(2);
  });
});