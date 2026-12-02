import { checkConversationAutomationActivity } from './automationSnoozeActivities';
import type { AutomationSkipMetadata } from '../utils/automationSnooze';
import { apiService } from '../services/apiService';
import { resolveOutreachActivity } from '../utils/outreachActivity';
import { workflowOwnerFilter } from '../utils/dispatchOwner';
import { createHash } from 'node:crypto';

export interface OutreachDeliveryResult extends AutomationSkipMetadata {
  success: boolean;
  deferred?: boolean;
  reason?: string;
  retryAt?: string;
  messageId?: string;
  alreadySent?: boolean;
  recipient?: string;
  attemptId?: string;
  receiptFingerprint?: string;
  verification?: { state: string; reason?: string };
}

// Same ordered receipt fields as the API. Legacy receipts without an attempt
// ID can only be closed if the exact evidence inspected there is still present.
function receiptFingerprint(data: Record<string, any>): string | undefined {
  if ('outreach_delivery' in data) return;
  const fields = [data.sent_at, data.provider_message_id, data.provider_call_id, data.external_message_id,
    data.delivery?.details?.message_id, data.delivery?.details?.api_messageId, data.agentmail_message_id];
  if (!fields.some(v => typeof v === 'string' && v.trim()) && data.delivery?.success !== true) return;
  return createHash('sha256').update(JSON.stringify([...fields, data.delivery?.success === true])).digest('hex');
}

/** Close only the claim inspected by the verifier. Never send or clear the original marker. */
export async function markOutreachUnverifiedActivity(request: {
  site_id: string; conversation_id: string; message_id: string;
  attemptId?: string; receiptFingerprint?: string; verificationReason?: string;
}): Promise<boolean> {
  const { supabaseServiceRole: db } = await import('../../lib/supabase/client');
  const { data: message, error } = await db.from('messages').select('custom_data,conversations!inner(site_id)')
    .eq('id', request.message_id).eq('conversation_id', request.conversation_id).eq('conversations.site_id', request.site_id)
    .eq('role', 'assistant').or(workflowOwnerFilter).maybeSingle();
  if (error) throw new Error(`Could not read uncertain delivery: ${error.message}`);
  const original = message?.custom_data;
  if (!original || !['sending', 'unverified'].includes(original.status)) return false;
  const sameEvidence = request.attemptId
    ? original.outreach_delivery?.state === 'dispatching' && original.outreach_delivery.attempt_id === request.attemptId
    : !!request.receiptFingerprint && receiptFingerprint(original) === request.receiptFingerprint;
  if (!sameEvidence) return false;
  if (original.status === 'unverified') return true; // Lost successful activity response.
  const at = new Date().toISOString();
  const next = { ...original, status: 'unverified', outreach_unverified_at: at,
    outreach_verification_reason: request.verificationReason || 'delivery_unverified' };
  delete next.outreach_deferred_until;
  const result = await db.from('messages').update({ custom_data: next, updated_at: at })
    .eq('id', request.message_id).eq('conversation_id', request.conversation_id).eq('role', 'assistant')
    .eq('custom_data', JSON.stringify(original)).select('id');
  if (result.error) throw new Error(`Could not record uncertain delivery: ${result.error.message}`);
  return result.data?.length === 1;
}

/** The API owns account selection, the shared daily budget, and send idempotency. */
export async function sendOutreachMessageActivity(request: {
  site_id: string;
  message_id: string;
  verify_only?: true;
}): Promise<OutreachDeliveryResult> {
  if (!request.verify_only) {
    const guard = await checkConversationAutomationActivity(request);
    if (guard.skipped) return { ...guard };
  }

  try {
    const response = await apiService.post<OutreachDeliveryResult>(
      '/api/agents/tools/sendOutreachMessage', request
    );
    if (response.success && response.data) return response.data;
    return {
      success: false,
      deferred: true,
      reason: response.error?.message || 'Outreach delivery could not be confirmed',
    };
  } catch (error) {
    // Never invalidate a lead or switch accounts after an ambiguous provider response.
    return { success: false, deferred: true, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function deferOutreachMessageActivity(request: {
  site_id: string;
  conversation_id: string;
  message_id: string;
  reason: string;
  retryAt?: string;
}): Promise<void> {
  const { supabaseServiceRole } = await import('../../lib/supabase/client');
  const { data: conversation, error: conversationError } = await supabaseServiceRole
    .from('conversations').select('id').eq('id', request.conversation_id)
    .eq('site_id', request.site_id).maybeSingle();
  if (conversationError || !conversation) throw new Error('Outreach conversation not found for site');

  const { data: message, error } = await supabaseServiceRole
    .from('messages').select('custom_data').eq('id', request.message_id)
    .eq('conversation_id', request.conversation_id).eq('custom_data->>status', 'sending').maybeSingle();
  if (error) throw new Error(`Could not read deferred outreach message: ${error.message}`);
  if (!message) return; // Already sent, revoked, or deferred by another run.

  const now = Date.now();
  const retryAt = request.retryAt ? Date.parse(request.retryAt) : NaN;
  const { error: updateError } = await supabaseServiceRole.from('messages').update({
    custom_data: {
      ...message.custom_data,
      status: 'accepted',
      outreach_activity: message.custom_data?.outreach_activity ?? resolveOutreachActivity(message.custom_data),
      outreach_deferred_reason: request.reason,
      outreach_deferred_until: new Date(Number.isFinite(retryAt) && retryAt > now ? retryAt : now + 60 * 60 * 1000).toISOString(),
    },
    updated_at: new Date(now).toISOString(),
  }).eq('id', request.message_id).eq('conversation_id', request.conversation_id)
    .eq('custom_data->>status', 'sending').or(workflowOwnerFilter)
    .eq('custom_data', JSON.stringify(message.custom_data));
  if (updateError) throw new Error(`Could not defer outreach message: ${updateError.message}`);
}