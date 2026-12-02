import path from 'node:path';
import { bundleWorkflowCode, DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { History, senderRun, supportRun } from './fixtures/channel-replay/history';

// Closed synthetic service histories. Temporal Core replays the real bundle;
// no activity executes and no Temporal server or credentials are needed.
function history(bounded: boolean) {
  const input = { site_id: 'site' };
  const h = new History('dailyProspectionWorkflow', supportRun, [input], { workflowId: 'parent', runId: senderRun, initiatedId: 1 });
  const call = (name: string, args: unknown[], output: unknown, seconds = 300) => h.activity(name, args, output, seconds, 3, 1);
  if (bounded) h.patch('daily-prospection-bounded-io-v1');
  h.upsert({ site_id: ['site'] });
  call(bounded ? 'dailyProspectionCronCheckActivity' : 'validateAndCleanStuckCronStatusActivity',
    ['dailyProspectionWorkflow', 'site', 24], { canProceed: true }, bounded ? 600 : 300);
  call(bounded ? 'dailyProspectionGateActivity' : 'validateWorkflowConfigActivity', ['site', 'leads_initial_cold_outreach'], { shouldExecute: true }, bounded ? 600 : 300);
  h.patch('outreach-activity-configuration-v1');
  call(bounded ? 'dailyProspectionConfigActivity' : 'getOutreachConfigurationActivity', bounded ? ['site'] : [{ ...input, activity_key: 'leads_initial_cold_outreach' }],
    { shouldExecute: true, dailyMessageLimit: 1 }, bounded ? 600 : 300);
  h.patch('cold-outreach-fill-configured-batch-v1');
  h.patch('cold-outreach-scan-until-exhausted-v1');
  call('logWorkflowExecutionActivity', [{ status: 'STARTED' }], {});
  call('saveCronStatusActivity', [{ status: 'RUNNING' }], null);
  h.patch('outbound-channel-health-gate-v1');
  call(bounded ? 'dailyProspectionChannelsActivity' : 'validateCommunicationChannelsActivity', [input],
    { success: true, hasAnyChannel: true, hasEmailChannel: true, availableChannels: ['email'] }, 600);
  h.patch('cold-outreach-effective-channels-v1');
  const site = { name: 'Example', user_id: 'owner', url: '' };
  if (bounded) call('dailyProspectionContextActivity', ['site'], { site, assignLeadsEnabled: false }, 600);
  else {
    call('getSiteActivity', ['site'], { success: true, site });
    call('getSettingsActivity', ['site'], { success: true, settings: {} });
  }
  const lead = { id: 'lead', email: 'lead@example.org' };
  call(bounded ? 'dailyProspectionPageActivity' : 'getProspectionLeadsActivity', [{ ...input, page: 0 }], { success: true, leads: [lead] }, 600);
  call(bounded ? 'dailyProspectionRankActivity' : 'sendLeadsToSalesAgentActivity', [bounded ? { leadIds: ['lead'] } : { leads: [lead] }],
    { success: true, selectedLeads: ['lead'], response: { important_accounts: [] } }, 600);
  call(bounded ? 'dailyProspectionPendingActivity' : 'countPendingMessagesActivity', [input], { success: true, count: 0 }, bounded ? 600 : 300);
  call(bounded ? 'dailyProspectionStartFollowUpActivity' : 'startLeadFollowUpWorkflowActivity', [{ ...input, lead_id: 'lead' }], { success: true }, bounded ? 600 : 300);
  call('saveCronStatusActivity', [{ status: 'COMPLETED' }], null);
  call('logWorkflowExecutionActivity', [{ status: 'COMPLETED' }], {});
  return h.close({ result: { success: true } });
}

it('replays pre-patch and bounded pagination, ranking and completion command paths', async () => {
  const logger = new DefaultLogger('ERROR');
  Runtime.install({ logger });
  try {
    const workflowBundle = await bundleWorkflowCode({ logger, workflowsPath: path.resolve(__dirname, '../src/temporal/workflows/dailyProspectionWorkflow.ts') });
    for (const bounded of [false, true]) await Worker.runReplayHistory({ workflowBundle }, history(bounded), 'daily-prospection-replay');
  } finally {
    await Runtime.instance().shutdown();
  }
});