import { patched, proxyActivities, startChild, ParentClosePolicy } from '@temporalio/workflow';
import type { Activities } from '../activities';
import { ACTIVITY_TIMEOUTS, RETRY_POLICIES } from '../config/timeouts';
import { sendWhatsappFromAgent } from './sendWhatsappFromAgentWorkflow';
import { sendChannelMessageFromAgentWorkflow } from './sendChannelMessageFromAgentWorkflow';
import { sendVoiceCallFromAgentWorkflow } from './sendVoiceCallFromAgentWorkflow';
import { resolveApprovedMessageDispatch } from './helpers/approvedMessageDispatch';
import { resolveApprovedMessageContent } from './helpers/approvedMessageContent';
import { settleInBatches } from './helpers/settleInBatches';
import { resolveOutreachActivity } from '../utils/outreachActivity';
import { responseFormatFields } from './helpers/responseFormat';
import { outboundMediaFields } from './helpers/outboundMedia';
import { pollTemplateDelivery } from './helpers/pollTemplateDelivery';
import { isTemplatePending, templateDeliveryMetadata, type TemplateDeliveryMetadata } from '../utils/templateDelivery';
import { savedTextIdentity } from '../utils/routedWhatsAppText';
import { CHAT_INTERVENTION } from '../utils/dispatchOwner';

const {
  checkConversationAutomationActivity,
  getApprovedMessagesActivity,
  claimApprovedMessagesBatchActivity,
  markMessageAsSendingActivity,
  resetStuckSendingMessagesActivity,
  updateMessageStatusToSentActivity,
  updateMessageTimestampActivity,
  updateConversationStatusAfterFollowUpActivity,
  updateTaskStatusToCompletedActivity,
  cleanupFailedFollowUpActivity,
  deferOutreachMessageActivity,
  markOutreachUnverifiedActivity,
} = proxyActivities<Activities>({
  startToCloseTimeout: '5 minutes',
  retry: RETRY_POLICIES.DATABASE,
});

const { sendEmailFromAgentActivity, sendOutreachMessageActivity, sendExactQueuedMessageActivity } = proxyActivities<Activities>({
  startToCloseTimeout: ACTIVITY_TIMEOUTS.EMAIL_OPERATIONS,
  retry: RETRY_POLICIES.NETWORK,
});

const { sendExactQueuedMessageActivity: sendExactAudioOnce } = proxyActivities<Activities>({
  startToCloseTimeout: ACTIVITY_TIMEOUTS.EMAIL_OPERATIONS,
  retry: { maximumAttempts: 1 },
});
const { sendChannelMessageFromAgentActivity: sendApprovedDmOnce } = proxyActivities<Activities>({
  startToCloseTimeout: ACTIVITY_TIMEOUTS.WHATSAPP_OPERATIONS,
  retry: { maximumAttempts: 1 },
});
const { sendWhatsAppFromAgentActivity: sendApprovedWhatsAppMediaOnce,
  sendEmailFromAgentActivity: sendApprovedEmailMediaOnce } = proxyActivities<Activities>({
  startToCloseTimeout: ACTIVITY_TIMEOUTS.EMAIL_OPERATIONS,
  retry: { maximumAttempts: 1 },
});

export async function sendApprovedMessagesWorkflow(): Promise<any> {
  console.log('🚀 Starting sendApprovedMessagesWorkflow...');
  const useBatchClaims = patched('send-approved-messages-batch-claims-v1');
  const useResponseFormat = patched('approved-message-response-format-v1');
  const useOutboundMedia = patched('approved-message-outbound-media-v1');
  const useOutstandMedia = patched('approved-outstand-media-delivery-v1');
  const useConfiguredOutreach = patched('outreach-configured-delivery-v1');
  const useExactCommentDelivery = patched('send-approved-comment-exact-target-v1');
  const useExactConnectionDelivery = patched('send-approved-connection-exact-delivery-v1');
  const useTemplatePolling = patched('approved-audio-template-polling-v1');
  const useSnooze = patched('conversation-automation-snooze-v1');
  let skippedCount = 0;
  let deferredCount = 0;
  let unverifiedCount = 0;
  let pendingCount = 0;
  const reconciliationNeeded: TemplateDeliveryMetadata[] = [];

  const resetResult = await resetStuckSendingMessagesActivity();
  if (resetResult.resetCount > 0) {
    console.log(`🔄 Recovered ${resetResult.resetCount} message(s) stuck in sending (will be retried).`);
  }
  if (resetResult.error) {
    console.warn('⚠️ resetStuckSendingMessages failed (non-fatal):', resetResult.error);
  }

  const snapshot = await getApprovedMessagesActivity();
  // An older activity may have returned an API-owned row. Do not even run
  // snooze, enrichment failure handling or a single-message dispatch on it.
  const approvedMessages = patched('approved-message-dispatch-owner-v1')
    ? snapshot?.filter(message => message.custom_data?.dispatch_owner !== CHAT_INTERVENTION)
    : snapshot;
  
  if (!approvedMessages || approvedMessages.length === 0) {
    console.log('✅ No approved messages to send.');
    return { processed: 0, success: 0, failed: 0 };
  }

  let messages = approvedMessages;
  if (useBatchClaims) {
    const claimedIds = await claimApprovedMessagesBatchActivity(
      approvedMessages.map((message) => ({
        message_id: message.message_id,
        conversation_id: message.conversation_id,
        site_id: message.site_id,
      }))
    );
    const claimedIdSet = new Set(claimedIds);
    messages = approvedMessages.filter((message) =>
      claimedIdSet.has(message.message_id)
    );
  }

  if (messages.length === 0) {
    return { processed: 0, success: 0, failed: 0 };
  }

  console.log(`Processing ${messages.length} approved messages in parallel...`);

  async function processOneMessage(msg: (typeof messages)[number]): Promise<boolean> {
    const media = useOutboundMedia ? outboundMediaFields(msg.custom_data || {}) : {};
    let sent = false;
    let voiceChildStarted = false;
    const channel = (msg.custom_data?.channel || msg.custom_data?.source || msg.channel || (msg.custom_data?.type === 'email' ? 'email' : 'whatsapp')).toLowerCase();
    // Exact delivery's legacy channel enum excludes Messenger. Its audio HTTP
    // handler resolves the saved connection_id authoritatively (never a default).
    const messengerAudio = useResponseFormat && channel === 'messenger' && msg.custom_data?.response_format === 'audio';
    const exactConnection = useExactConnectionDelivery && !messengerAudio
      && Object.prototype.hasOwnProperty.call(msg.custom_data || {}, 'connection_id');
    const dispatch = resolveApprovedMessageDispatch(
      channel,
      msg.custom_data?.voice_mode
    );
    const resolvedMessage = resolveApprovedMessageContent(
      msg.content,
      msg.custom_data,
      dispatch === 'whatsapp-child'
    );
    const deliveryContent = resolvedMessage.content;
    const messageId = msg.message_id;
    const managedOutreach = useConfiguredOutreach && (msg.custom_data?.outreach_activity !== undefined || !!resolveOutreachActivity(msg.custom_data));
    const data = msg.custom_data || {};
    const verifyOnly = managedOutreach && (data.outreach_delivery?.state === 'dispatching' || data.outreach_delivery?.state === 'sent' ||
      !!(data.sent_at || data.provider_message_id || data.provider_call_id || data.external_message_id || data.agentmail_message_id ||
      data.delivery?.success === true || data.delivery?.details?.message_id || data.delivery?.details?.api_messageId)) && patched('outreach-verify-only-v1');
    const routedChild = dispatch === 'whatsapp-child' && !managedOutreach && !exactConnection && !media.media_url
      && !msg.custom_data?.audio_delivery && !msg.custom_data?.native_media_delivery
      && (msg.custom_data?.response_format === undefined || msg.custom_data.response_format === 'text')
      && !!savedTextIdentity(msg) && patched('approved-whatsapp-saved-text-child-v1');
    const exactTemplateAudio = useTemplatePolling && useResponseFormat && exactConnection && !managedOutreach
      && channel === 'whatsapp' && msg.custom_data?.response_format === 'audio';
    let sentMessageId: string | undefined;
    let sentRecipient: string | undefined;
    let deliveryMetadata: TemplateDeliveryMetadata = {};

    const COMMENT_CHANNELS = ['facebook', 'instagram', 'threads', 'linkedin', 'x', 'twitter', 'youtube'];

    try {
      // Routed text checks suppression in the API (also on every poll). The
      // legacy guard may write skipped on a message with a prior routed attempt.
      if (useSnooze && !routedChild && !verifyOnly) {
        const guard = await checkConversationAutomationActivity({ site_id: msg.site_id, conversation_id: msg.conversation_id, message_id: messageId });
        if (guard.skipped) { skippedCount++; return false; }
      }
      if (resolvedMessage.unresolved.length > 0 && !verifyOnly) {
        throw new Error(
          `Unresolved delivery placeholders: ${resolvedMessage.unresolved.join(', ')}`
        );
      }
      if (managedOutreach) {
        const result = await sendOutreachMessageActivity({ site_id: msg.site_id, message_id: messageId, ...(verifyOnly ? { verify_only: true as const } : {}) });
        if (result.skipped) { skippedCount++; return false; }
        if (!result.success) {
          if (result.reason === 'delivery_unverified' && result.deferred === false && patched('outreach-terminal-unverified-v1')) {
            // A verifier result is not a failed send. Never enter generic
            // cleanup/deferral, even if storing this decision fails or races.
            try {
              if (await markOutreachUnverifiedActivity({ site_id: msg.site_id, conversation_id: msg.conversation_id,
                message_id: messageId, attemptId: result.attemptId, receiptFingerprint: result.receiptFingerprint,
                verificationReason: result.verification?.reason || result.verification?.state })) unverifiedCount++;
            } catch (error) { console.error('Could not persist outreach verification result', messageId, error); }
            return false;
          }
          await deferOutreachMessageActivity({
            site_id: msg.site_id,
            conversation_id: msg.conversation_id,
            message_id: messageId,
            reason: result.reason || 'Outreach delivery deferred',
            retryAt: result.retryAt,
          });
          deferredCount++;
          return false;
        }
        sent = true;
        sentMessageId = result.messageId;
        sentRecipient = result.recipient;
      } else if (useOutstandMedia && media.media_url && channel === 'instagram' && !exactConnection) {
        // The API reloads the scoped saved assistant and Outstand conversation.
        // No account/default-channel fallback is permitted for this saved identity.
        const result = await sendApprovedDmOnce({ channel, to: msg.lead_phone || msg.conversation_id,
          site_id: msg.site_id, message: msg.content || '', message_id: messageId,
          conversation_id: msg.conversation_id, lead_id: msg.lead_id, custom_data: msg.custom_data,
          ...media });
        if (result.skipped) { skippedCount++; return false; }
        if (!result.success || !result.messageId) throw new Error('Outstand DM acceptance not confirmed');
        // Outstand returns async pending. The API binds the receipt, webhook owns final status.
        pendingCount++;
        return false;
      } else if (useOutstandMedia && media.media_url && !exactConnection && ['whatsapp', 'email'].includes(channel)) {
        // Legacy adapters resolve their current configured account; API reloads the saved scoped media.
        // Never substitute a Zavu connection or text template if that adapter refuses delivery.
        const provider = msg.custom_data?.channel_delivery?.provider || msg.custom_data?.delivery_provider || msg.custom_data?.provider;
        if (provider === 'zavu') throw new Error('Saved Zavu media requires an exact connection; refusing legacy adapter fallback');
        const identity = { site_id: msg.site_id, message_id: messageId, conversation_id: msg.conversation_id,
          lead_id: msg.lead_id, agent_id: msg.custom_data?.userId, message: msg.content || '', ...media };
        const result = channel === 'whatsapp'
          ? await sendApprovedWhatsAppMediaOnce({ ...identity, phone_number: msg.lead_phone, responseWindowEnabled: true })
          : await sendApprovedEmailMediaOnce({ ...identity, email: msg.lead_email,
            subject: msg.custom_data?.title || msg.custom_data?.subject || 'Follow-up' });
        if (result.skipped) { skippedCount++; return false; }
        if (!result.success || !result.messageId || result.messageId === 'unknown'
          || ('template_required' in result && result.template_required)) throw new Error('Media adapter acceptance not confirmed');
        return true; // API owns receipt/status; no worker overwrite or alternate provider call.
      } else if (exactConnection || media.media_url) {
        const request = { site_id: msg.site_id, message_id: msg.message_id,
          conversation_id: msg.conversation_id, channel };
        const result = exactTemplateAudio
          ? await pollTemplateDelivery(() => sendExactAudioOnce({ ...request, response_format: 'audio' }), messageId, request)
          : media.media_url ? await sendExactAudioOnce({ ...request, existing_media: true }) : await sendExactQueuedMessageActivity(request);
        if (exactTemplateAudio && isTemplatePending(result)) {
          pendingCount++;
          return false; // API keeps queued; do not complete tasks or reset its receipt.
        }
        if (result.skipped) { skippedCount++; return false; }
        if (!result.success) {
          if (exactTemplateAudio) {
            if (result.needs_reconciliation) reconciliationNeeded.push(templateDeliveryMetadata(result));
            return false; // Never defer/reset a saved receipt after failed reconciliation or explicit stop.
          }
          await deferOutreachMessageActivity({ site_id: msg.site_id, conversation_id: msg.conversation_id,
            message_id: msg.message_id, reason: result.reason || 'Exact delivery unavailable' });
          deferredCount++;
          return false;
        }
        sent = true;
        sentMessageId = result.messageId;
        sentRecipient = result.recipient;
        if (exactTemplateAudio) deliveryMetadata = templateDeliveryMetadata(result);
      } else if (channel === 'email') {
        if (!msg.lead_email) {
          throw new Error('No email address for lead');
        }
        console.log(`📧 Sending email to ${msg.lead_email}...`);
        const emailResult = await sendEmailFromAgentActivity({
          email: msg.lead_email,
          subject: msg.custom_data?.title || msg.custom_data?.subject || 'Follow-up',
          message: deliveryContent,
          site_id: msg.site_id,
          agent_id: msg.custom_data?.userId,
          lead_id: msg.lead_id,
          from: msg.custom_data?.siteName || 'Sales Agent',
          ...(useSnooze ? { conversation_id: msg.conversation_id, message_id: msg.message_id } : {}),
        });
        if (emailResult.skipped) { skippedCount++; return false; }
        if (emailResult.success) {
          sent = true;
          sentMessageId = emailResult.messageId;
          console.log(`✅ Email sent successfully.`);
        } else {
          throw new Error(`Email sending failed: ${emailResult.messageId}`);
        }
      } else if (COMMENT_CHANNELS.includes(channel)) {
        console.log(`📢 Dispatching ${channel} comment (child runs in background)...`);
        if (!useBatchClaims) {
          const claim = await markMessageAsSendingActivity({
            message_id: msg.message_id,
            conversation_id: msg.conversation_id,
            site_id: msg.site_id,
          });
          if (!claim.success) return false;
        }

        const channelWorkflowId = `send-${channel}-approved-${msg.message_id}-${Date.now()}`;
        const commentChild = await startChild(sendChannelMessageFromAgentWorkflow, {
          workflowId: channelWorkflowId,
          args: [{
            channel,
            to: msg.lead_id || 'social-comment-user',
            message: deliveryContent,
            site_id: msg.site_id,
            agent_id: msg.custom_data?.userId,
            conversation_id: msg.conversation_id,
            lead_id: msg.lead_id,
            message_id: msg.message_id,
            custom_data: msg.custom_data,
          }],
          parentClosePolicy: ParentClosePolicy.PARENT_CLOSE_POLICY_ABANDON,
        });
        if (useExactCommentDelivery && msg.custom_data?.source === 'comment') {
          // Starting a child is not delivery. The API validates the saved target
          // and owns its claim/receipt; do not run generic status writes.
          const result = await commentChild.result();
          if (result?.skipped) { skippedCount++; return false; }
        }
        
        sent = true;
        console.log(`✅ ${channel} child started (workflowId: ${channelWorkflowId}).`);
        return true;
      } else if (dispatch === 'whatsapp-child') {
        if (!msg.lead_phone && !routedChild) {
          throw new Error('No phone number for lead');
        }
        console.log('📱 Dispatching saved WhatsApp message (child runs in background)...');
        if (!useBatchClaims) {
          const claim = await markMessageAsSendingActivity({
            message_id: msg.message_id,
            conversation_id: msg.conversation_id,
            site_id: msg.site_id,
          });
          if (!claim.success) return false;
        }

        // The child refreshes media before selecting its path. A phone, if
        // present, is for that legacy path only; routed text never forwards it.
        let cleanPhone = msg.lead_phone?.replace(/[^\d+]/g, '');
        if (cleanPhone) cleanPhone = cleanPhone.startsWith('+')
          ? '+' + cleanPhone.slice(1).replace(/\+/g, '') : cleanPhone.replace(/\+/g, '');
        const whatsappWorkflowId = `send-whatsapp-approved-${msg.message_id}-${Date.now()}`;
        await startChild(sendWhatsappFromAgent, {
          workflowId: whatsappWorkflowId,
          args: [{
            phone_number: cleanPhone,
            message: msg.content,
            site_id: msg.site_id,
            from: msg.custom_data?.siteName || 'Sales Agent',
          ...(useSnooze ? { conversation_id: msg.conversation_id, message_id: msg.message_id } : {}),
            agent_id: msg.custom_data?.userId,
            lead_id: msg.lead_id,
            conversation_id: msg.conversation_id,
            message_id: msg.message_id,
            responseWindowEnabled: false,
            fromApprovedWorkflow: true,
            approvedWorkflowCustomData: msg.custom_data ?? undefined,
            ...(useResponseFormat ? responseFormatFields(msg.custom_data?.response_format) : {}),
          }],
          parentClosePolicy: ParentClosePolicy.PARENT_CLOSE_POLICY_ABANDON,
        });
        // Do not await child result: each hourly run processes its batch and exits; child updates DB on success/failure
        sent = true;
        console.log(`✅ WhatsApp child started (workflowId: ${whatsappWorkflowId}).`);
        return true;
      } else {
        if (!msg.lead_phone) {
          throw new Error(`No phone number for ${channel} recipient`);
        }
        if (!useBatchClaims) {
          const claim = await markMessageAsSendingActivity({
            message_id: msg.message_id,
            conversation_id: msg.conversation_id,
            site_id: msg.site_id,
          });
          if (!claim.success) return false;
        }

        let recipient = msg.lead_phone.replace(/[^\d+]/g, '');
        recipient = recipient.startsWith('+')
          ? `+${recipient.slice(1).replace(/\+/g, '')}`
          : recipient.replace(/\+/g, '');

        if (dispatch === 'voice-call-child') {
          const workflowId = `send-voice-call-approved-${msg.message_id}`;
          const voiceChild = await startChild(sendVoiceCallFromAgentWorkflow, {
            workflowId,
            args: [{
              to: recipient,
              message: deliveryContent,
              site_id: msg.site_id,
              agent_id: msg.custom_data?.userId,
              conversation_id: msg.conversation_id,
              lead_id: msg.lead_id,
              message_id: msg.message_id,
              audience_id: msg.custom_data?.audience_id,
              language: msg.custom_data?.language,
              max_duration_minutes: msg.custom_data?.max_duration_minutes,
            }],
            parentClosePolicy: ParentClosePolicy.PARENT_CLOSE_POLICY_ABANDON,
          });
          voiceChildStarted = true;
          const result = await voiceChild.result();
          if (result?.skipped) { skippedCount++; return false; }
          console.log(`✅ Voice call child completed placement (workflowId: ${workflowId}).`);
        } else {
          const workflowId = `send-${channel}-approved-${msg.message_id}`;
          await startChild(sendChannelMessageFromAgentWorkflow, {
            workflowId,
            args: [{
              channel,
              to: recipient,
              message: useResponseFormat && msg.custom_data?.response_format === 'audio' ? msg.content : deliveryContent,
              site_id: msg.site_id,
              agent_id: msg.custom_data?.userId,
              conversation_id: msg.conversation_id,
              lead_id: msg.lead_id,
              message_id: msg.message_id,
              custom_data: msg.custom_data,
              ...(useResponseFormat ? responseFormatFields(msg.custom_data?.response_format) : {}),
            }],
            parentClosePolicy: ParentClosePolicy.PARENT_CLOSE_POLICY_ABANDON,
          });
          console.log(`✅ ${channel} child started (workflowId: ${workflowId}).`);
        }
        sent = true;
        return true;
      }

      if (sent && channel === 'voice' && (managedOutreach || (exactConnection && msg.custom_data?.voice_mode === 'agent_call'))) {
        // The tracked-call service and its webhooks own call status. A callback
        // may already have recorded no-answer/failed; never overwrite it as sent.
        return true;
      }
      if (sent && (managedOutreach || exactConnection || channel === 'email')) {
        await updateMessageStatusToSentActivity({
          message_id: messageId,
          conversation_id: msg.conversation_id,
          lead_id: msg.lead_id,
          site_id: msg.site_id,
          delivery_channel: channel,
          delivery_success: true,
          delivery_details: {
            ...deliveryMetadata,
            recipient: sentRecipient || (['email', 'whatsapp', 'sms', 'voice'].includes(channel)
              ? channel === 'email' ? msg.lead_email : msg.lead_phone : undefined),
            message_id: sentMessageId,
            timestamp: new Date().toISOString()
          }
        });
        await updateMessageTimestampActivity({
          message_id: messageId,
          conversation_id: msg.conversation_id,
          lead_id: msg.lead_id,
          site_id: msg.site_id,
          delivery_timestamp: new Date().toISOString(),
          delivery_channel: channel
        });
        await updateConversationStatusAfterFollowUpActivity({
          conversation_id: msg.conversation_id,
          lead_id: msg.lead_id,
          site_id: msg.site_id,
          response_data: msg.custom_data,
          additional_data: {
            message_ids: [messageId],
            conversation_ids: [msg.conversation_id]
          }
        });
        await updateTaskStatusToCompletedActivity({
          lead_id: msg.lead_id,
          site_id: msg.site_id,
          stage: 'awareness',
          status: 'completed',
          notes: `Task completed after successful ${channel} message delivery via sendApprovedMessagesWorkflow`
        });
        return true;
      }
      return false;
    } catch (error) {
      if (routedChild) {
        // An uncertain child start must not invalidate a contact, overwrite the
        // router's receipt, or delete the saved message out from under the child.
        return false;
      }
      if (exactTemplateAudio && !sent) {
        // No defer/reset, cleanup, or fallback after rejection or uncertain dispatch.
        // The API owns terminal status and any receipt requiring reconciliation.
        return false;
      }
      if (media.media_url && !sent) return false; // Keep the saved media/receipt; no text fallback, cleanup or automatic redispatch.
      if (useExactCommentDelivery && msg.custom_data?.source === 'comment') {
        console.error(`Comment delivery failed for saved proposal ${messageId}; retaining it for review`, error);
        return false;
      }
      console.error(`❌ Failed to send message ${msg.message_id}:`, error);
      if ((managedOutreach || exactConnection) && !sent) {
        // Policy/cap/network failures must not invalidate contacts or trigger another provider.
        await deferOutreachMessageActivity({
          site_id: msg.site_id,
          conversation_id: msg.conversation_id,
          message_id: messageId,
          reason: error instanceof Error ? error.message : String(error),
        });
        deferredCount++;
        return false;
      }
      if (!sent) {
        if (dispatch === 'voice-call-child' && voiceChildStarted) {
          return false;
        }
        const failureReason = error instanceof Error ? error.message : String(error);
        try {
          const recipient = channel === 'email' ? msg.lead_email : msg.lead_phone;
          const delivery_details: Record<string, unknown> = {
            status: 'failed',
            error: failureReason,
            timestamp: new Date().toISOString(),
          };
          if (recipient != null && recipient !== '') {
            delivery_details.recipient = recipient;
          }
          if (channel === 'email') {
            const subject = msg.custom_data?.title || msg.custom_data?.subject || 'Follow-up';
            if (subject) delivery_details.subject = subject;
          } else if (msg.lead_phone != null && msg.lead_phone !== '') {
            delivery_details.phone_number = msg.lead_phone;
          }
          await updateMessageStatusToSentActivity({
            message_id: messageId,
            conversation_id: msg.conversation_id,
            lead_id: msg.lead_id,
            site_id: msg.site_id,
            delivery_channel: channel,
            delivery_success: false,
            delivery_details,
          });
        } catch (updateErr) {
          console.error(`⚠️ Failed to update message status to failed:`, updateErr);
        }
        try {
          const cleanupPayload: Record<string, unknown> = {
            lead_id: msg.lead_id,
            site_id: msg.site_id,
            conversation_id: msg.conversation_id,
            message_id: messageId,
            failure_reason: failureReason,
            delivery_channel: channel,
          };
          if (channel === 'email' && msg.lead_email != null && msg.lead_email !== '') {
            Object.assign(cleanupPayload, { email: msg.lead_email });
          } else if (channel !== 'email' && msg.lead_phone != null && msg.lead_phone !== '') {
            Object.assign(cleanupPayload, { phone_number: msg.lead_phone });
          }
          const cleanupResult = await cleanupFailedFollowUpActivity(cleanupPayload as Parameters<typeof cleanupFailedFollowUpActivity>[0]);
          if (cleanupResult.success) {
            console.log(`🧹 Cleanup completed for failed message ${messageId}:`, cleanupResult.cleanup_summary ?? { conversation_deleted: cleanupResult.conversation_deleted, message_deleted: cleanupResult.message_deleted });
          } else {
            console.warn(`⚠️ Cleanup failed for message ${messageId}:`, cleanupResult.error);
          }
        } catch (cleanupErr) {
          console.error(`❌ Cleanup activity failed for message ${messageId}:`, cleanupErr);
        }
      } else {
        console.error(`⚠️ Message ${messageId} was sent successfully but a post-send update failed; delivery status not changed.`, error);
        return true; // Count as success: message was delivered; only post-send updates failed
      }
      return false;
    }
  }

  const voiceCallMessages = messages.filter((msg) => {
    const channel = (
      msg.custom_data?.channel
      || msg.custom_data?.source
      || msg.channel
      || (msg.custom_data?.type === 'email' ? 'email' : 'whatsapp')
    ).toLowerCase();
    if (useConfiguredOutreach && channel === 'voice'
      && (msg.custom_data?.outreach_activity !== undefined || resolveOutreachActivity(msg.custom_data))) return true;
    return resolveApprovedMessageDispatch(
      channel,
      msg.custom_data?.voice_mode
    ) === 'voice-call-child';
  });
  const regularMessages = messages.filter(
    (message) => !voiceCallMessages.includes(message)
  );

  const regularResultsPromise = Promise.allSettled(regularMessages.map((msg) => {
    console.log(`📤 Processing message ${msg.message_id} (Lead: ${msg.lead_id})...`);
    return processOneMessage(msg);
  }));
  const voiceCallResults = await settleInBatches(
    voiceCallMessages,
    5,
    (msg) => {
      console.log(`📞 Processing Voice call ${msg.message_id} (Lead: ${msg.lead_id})...`);
      return processOneMessage(msg);
    }
  );
  const results = [...await regularResultsPromise, ...voiceCallResults];

  const successCount = results.filter((r) => r.status === 'fulfilled' && r.value === true).length;
  const failedCount = results.filter((r) => r.status === 'rejected' || (r.status === 'fulfilled' && r.value === false)).length - deferredCount - pendingCount - skippedCount - unverifiedCount;

  return { processed: messages.length, success: successCount, failed: failedCount, deferred: deferredCount,
    ...(unverifiedCount ? { unverified: unverifiedCount } : {}),
    ...(useSnooze ? { skipped: skippedCount } : {}),
    ...(useTemplatePolling ? { pending: pendingCount } : {}),
    ...(reconciliationNeeded.length ? { needs_reconciliation: reconciliationNeeded } : {}) };
}
