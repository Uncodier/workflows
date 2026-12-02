-- One-time incident recovery. Run with an authorized production writer AFTER
-- deploying terminal status support. No provider calls, no changes to attempt
-- identity, no change for an active claim or a message with a receipt.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
DO $$
DECLARE changed integer;
BEGIN
  UPDATE public.messages AS m
  SET custom_data = (m.custom_data - 'outreach_deferred_until') || jsonb_build_object(
        'status', 'unverified', 'outreach_verification_reason', 'missing_reference', 'outreach_unverified_at', now()),
      updated_at = now()
  FROM public.conversations AS c
  WHERE c.id = m.conversation_id AND c.site_id = '9be0a6a2-5567-41bf-ad06-cb4014f0faf2'
    AND m.created_at >= '2026-11-27T00:00:00Z' AND m.created_at < '2026-12-01T00:00:00Z'
    AND m.role = 'assistant' AND m.custom_data->>'status' = 'accepted'
    AND m.custom_data->>'outreach_deferred_reason' = 'delivery_uncertain'
    AND m.custom_data->>'dispatch_owner' IS NULL
    AND m.custom_data#>>'{outreach_delivery,account_id}' = 'b2373371-309a-4aa9-83ad-74a30577f690'
    AND m.custom_data#>>'{outreach_delivery,channel}' = 'email'
    AND m.custom_data#>>'{outreach_delivery,activity}' = 'leads_initial_cold_outreach'
    AND m.custom_data#>>'{outreach_delivery,state}' = 'dispatching'
    AND m.custom_data#>>'{outreach_delivery,attempt_id}' IS NOT NULL
    AND m.custom_data#>>'{outreach_delivery,reference}' IS NULL
    AND m.custom_data#>>'{outreach_delivery,sent_at}' IS NULL
    AND m.custom_data#>>'{outreach_delivery,provider_message_id}' IS NULL
    AND NOT (m.custom_data ?| ARRAY['sent_at','delivery','provider_message_id','provider_call_id','external_message_id','agentmail_message_id']);
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed > 16 THEN RAISE EXCEPTION 'Unexpected scope: % messages; rolling back', changed; END IF;
  RAISE NOTICE '% uncertain legacy messages marked unverified', changed;
END $$;
COMMIT;