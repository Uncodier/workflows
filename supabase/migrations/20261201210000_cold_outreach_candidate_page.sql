BEGIN;

-- Coarse candidate scan only. The worker still evaluates recipient validity,
-- suppression, sequence history, and task vetoes before sending or marking cold.
CREATE FUNCTION public.cold_outreach_candidate_page(
  p_site_id uuid,
  p_segment_ids uuid[],
  p_channels text[],
  p_after_created_at timestamptz,
  p_after_id uuid,
  p_page_size integer
) RETURNS SETOF public.leads
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT l.*
  FROM public.leads AS l
  WHERE l.site_id = p_site_id
    AND l.status IN ('new', 'contacted')
    AND l.assignee_id IS NULL
    AND (p_segment_ids IS NULL OR l.segment_id = ANY (p_segment_ids))
    -- This lower bound is usable by the existing (site_id, created_at) index
    -- even when the planner cannot simplify the optional cursor predicate.
    AND l.created_at >= COALESCE(p_after_created_at, '-infinity'::timestamptz)
    AND (
      (p_after_created_at IS NULL AND p_after_id IS NULL)
      OR (p_after_created_at IS NOT NULL AND p_after_id IS NOT NULL
        AND (l.created_at, l.id) > (p_after_created_at, p_after_id))
    )
    AND (
      -- External recipients can live in lead metadata or conversations. Do
      -- not narrow their audience using direct-channel contact fields.
      EXISTS (
        SELECT 1 FROM pg_catalog.unnest(p_channels) AS channel(name)
        WHERE channel.name NOT IN ('email', 'whatsapp', 'sms', 'voice')
      )
      OR ('email' = ANY (p_channels)
        AND l.email COLLATE "C" ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
        AND l.email COLLATE "C" <> 'no-email@example.com')
      OR (p_channels && ARRAY['whatsapp', 'sms', 'voice']::text[]
        AND l.phone COLLATE "C" ~ '^[+][1-9][0-9]{6,14}$')
      OR EXISTS (
        -- Keep leads that may need marking cold despite no longer having a
        -- reachable recipient. Legacy sends need not have an activity tag;
        -- only known collections are excluded. Leave timing, deduplication,
        -- replies, and uncertainty to the worker's history evaluator.
        SELECT 1
        FROM public.conversations AS c
        JOIN public.messages AS m ON m.conversation_id = c.id
        WHERE c.site_id = p_site_id AND c.lead_id = l.id
          AND m.role = 'assistant'
          AND m.custom_data->>'outreach_activity' IS DISTINCT FROM 'invoices_due'
          AND m.custom_data#>>'{outreach_delivery,activity}' IS DISTINCT FROM 'invoices_due'
          AND (
            m.custom_data->>'status' = 'sent'
            OR m.custom_data#>'{delivery,success}' = 'true'::jsonb
            OR m.custom_data#>>'{outreach_delivery,state}' = 'sent'
          )
      )
    )
  ORDER BY l.created_at, l.id
  LIMIT CASE WHEN p_page_size > 0 THEN p_page_size::bigint + 1 ELSE 0 END;
$function$;

REVOKE ALL ON FUNCTION public.cold_outreach_candidate_page(uuid, uuid[], text[], timestamptz, uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cold_outreach_candidate_page(uuid, uuid[], text[], timestamptz, uuid, integer)
  TO service_role;

COMMIT;