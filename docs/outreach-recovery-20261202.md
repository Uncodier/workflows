# Recovery: uncertain deliveries and the December 2 prospection run

Two independent repairs. `unverified` is neither a successful send nor a failed
send eligible for retry. Keep the original `outreach_delivery` marker and all
receipt clues. Never clear a marker to force a new send.

1. Apply the reviewed chat moderation migration from the market-fit repo,
   `supabase/migrations/20261202120000_protect_unverified_outreach_moderation.sql`,
   to exclude uncertain attempts from bulk actions as well as from UI controls.
   Release the API accepting `verify_only`, the chat UI handling `unverified`,
   and then the Workflows workers built from source. Wait for old pollers to
   drain. No new column or extension is required. `verify_only` must never
   reserve budget or enter transport even when evidence changes concurrently.
2. The approval worker reconciles due `accepted` rows using the original
   attempt; confirmed exact matches can be finalized, and a result that cannot
   be verified is recorded using a conditional write. For the 16 legacy emails
   inspected (Makinari, Nov 27–30), there was no reference to reconcile. To
   classify them immediately rather than waiting for the normal deferral to
   expire, an authorized writer can run
   `scripts/reconcile-makinari-legacy-outreach-20261202.sql`. This transaction
   is restricted to that incident. Repeating it leaves classified rows alone.
3. Verify the count in `messages` joined via `conversations.site_id` for
   `9be0a6a2-5567-41bf-ad06-cb4014f0faf2`. Check `custom_data.status`,
   `outreach_delivery.state`, and whether the provider reference exists. Do not
   equate `unverified` with `sent`, or release the lead to another send channel.
4. To recover the missed draft batch **after the updated worker rollout**,
   inspect `dailyProspectionWorkflow-executed-9be0a6a2-5567-41bf-ad06-cb4014f0faf2-2026-12-02`
   (original run `01a23745-0604-7b9e-8982-e844a681aa11`). Proceed only if the
   latest run is still that terminated run, no follow-up generation was queued,
   no replacement batch has run, and the site's current timing/approval policy
   still allows this batch. Do not run an overdue catch-up on top of a later
   scheduled batch. Start a **fresh execution** with the same workflow ID,
   original input and task queue, ID conflict policy `Fail`, reuse policy
   `AllowDuplicateFailedOnly`. Do not reset the pre-patch history or rerun the
   whole daily engine. Confirm `daily-prospection-bounded-io-v1` in the new
   history, queue counts in its result, and actual pending drafts in the site.
   The 80 eligible leads observed in the failed run are not a guaranteed draft
   count: eligibility and assignment are recomputed, not copied from that run.