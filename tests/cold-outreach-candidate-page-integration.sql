-- Run only on a fresh, isolated local PostgreSQL cluster as its bootstrap user:
-- psql -X -v ON_ERROR_STOP=1 -f tests/cold-outreach-candidate-page-integration.sql
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;

-- Reproduce Supabase's function defaults so the migration must revoke direct
-- grants as well as PostgreSQL's implicit PUBLIC grant.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TABLE public.leads (
  id uuid PRIMARY KEY,
  site_id uuid,
  segment_id uuid,
  created_at timestamptz NOT NULL,
  assignee_id uuid,
  status text NOT NULL,
  email text,
  phone text
);
CREATE TABLE public.conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id uuid,
  lead_id uuid REFERENCES public.leads(id)
);
CREATE TABLE public.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.conversations(id),
  role text NOT NULL,
  custom_data jsonb
);
GRANT USAGE ON SCHEMA public TO service_role;
GRANT SELECT ON public.leads, public.conversations, public.messages TO service_role;

\ir ../supabase/migrations/20261201210000_cold_outreach_candidate_page.sql

BEGIN;
DO $test$
DECLARE
  fn regprocedure := 'public.cold_outreach_candidate_page(uuid,uuid[],text[],timestamptz,uuid,integer)'::regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc WHERE oid = fn AND NOT prosecdef AND provolatile = 's'
      AND proretset AND prorettype = 'public.leads'::regtype AND pronargdefaults = 0
  ) THEN RAISE EXCEPTION 'Unexpected candidate RPC properties'; END IF;
  IF NOT has_function_privilege('service_role', fn, 'EXECUTE')
     OR has_function_privilege('anon', fn, 'EXECUTE')
     OR has_function_privilege('authenticated', fn, 'EXECUTE')
     OR EXISTS (
       SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
       WHERE p.oid = fn AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
     )
  THEN RAISE EXCEPTION 'RPC execution must be granted only to service_role (apart from the owner)'; END IF;
END
$test$;

INSERT INTO public.leads (id, site_id, segment_id, created_at, assignee_id, status, email, phone)
SELECT ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
  CASE WHEN n = 9 THEN '00000000-0000-0001-0000-000000000002' ELSE '00000000-0000-0001-0000-000000000001' END::uuid,
  CASE WHEN n IN (1, 2, 5, 6, 7, 8, 9, 12, 13, 14, 15, 16, 17, 18, 19) THEN '00000000-0000-0002-0000-000000000001'
       WHEN n IN (3, 4) THEN '00000000-0000-0002-0000-000000000002' END::uuid,
  CASE WHEN n = 10 THEN '2026-01-01 00:00:00.123455Z'
       WHEN n = 4 THEN '2026-01-01 00:00:00.123457Z' ELSE '2026-01-01 00:00:00.123456Z' END::timestamptz,
  CASE WHEN n = 7 THEN '00000000-0000-0003-0000-000000000001' END::uuid,
  CASE WHEN n = 8 THEN 'qualified' WHEN n IN (2, 12, 13, 14) THEN 'contacted' ELSE 'new' END,
  CASE WHEN n IN (1, 2, 4, 7, 8, 9, 10) THEN 'lead@example.test'
       WHEN n = 5 THEN 'no-email@example.com' WHEN n = 6 THEN 'not-an-email' WHEN n = 11 THEN '   ' END,
  CASE WHEN n = 3 THEN '+15551234567' WHEN n = 6 THEN 'not-a-phone' WHEN n = 11 THEN '' END
FROM generate_series(1, 19) AS n;

-- Inserts are intentionally not in cursor order; lead 12 has multiple matching
-- messages to prove the maintenance branch does not duplicate rows.
WITH cases(n, role, custom_data, wrong_site) AS (VALUES
  (12, 'assistant', '{"status":"sent"}'::jsonb, false),
  (12, 'assistant', '{"status":"sent","outreach_activity":"leads_initial_cold_outreach"}', false),
  (13, 'assistant', '{"delivery":{"success":true}}', false),
  (14, 'assistant', '{"outreach_delivery":{"state":"sent","activity":"leads_initial_cold_outreach"}}', false),
  (15, 'assistant', '{"status":"sent"}', true),
  (16, 'user', '{"status":"sent"}', false),
  (17, 'assistant', '{"status":"pending","delivery":{"success":"true"}}', false),
  (18, 'assistant', '{"status":"sent","outreach_activity":"invoices_due"}', false),
  (19, 'assistant', '{"delivery":{"success":true},"outreach_delivery":{"activity":"invoices_due"}}', false)
), numbered AS (
  SELECT gen_random_uuid() AS id,
    ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid AS lead_id,
    CASE WHEN wrong_site THEN '00000000-0000-0001-0000-000000000002' ELSE '00000000-0000-0001-0000-000000000001' END::uuid AS site_id,
    role, custom_data
  FROM cases
), inserted AS (
  INSERT INTO public.conversations (id, site_id, lead_id)
  SELECT id, site_id, lead_id FROM numbered RETURNING id
)
INSERT INTO public.messages (conversation_id, role, custom_data)
SELECT id, role, custom_data FROM numbered JOIN inserted USING (id);

INSERT INTO public.leads (id, site_id, created_at, status, email)
SELECT ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
  '00000000-0000-0001-0000-000000000003', '2026-01-01 00:00:00.123456Z', 'new', 'lead@example.test'
FROM generate_series(101, 133) AS n;

SET LOCAL ROLE service_role;

DO $test$
DECLARE
  site uuid := '00000000-0000-0001-0000-000000000001';
  big_site uuid := '00000000-0000-0001-0000-000000000003';
  segment uuid := '00000000-0000-0002-0000-000000000001';
  ids integer[];
  channels text[];
  expected integer[];
  cursor_at timestamptz;
  cursor_id uuid;
BEGIN
  -- Use ordinality to test the RPC's order rather than sorting the result.
  FOR channels, expected IN VALUES
    (ARRAY['email'], ARRAY[10, 1, 2, 12, 13, 14, 4]),
    (ARRAY['whatsapp'], ARRAY[3, 12, 13, 14]),
    (ARRAY['sms'], ARRAY[3, 12, 13, 14]),
    (ARRAY['voice'], ARRAY[3, 12, 13, 14]),
    (ARRAY['email', 'whatsapp'], ARRAY[10, 1, 2, 3, 12, 13, 14, 4]),
    (ARRAY['external_platform', 'email'], ARRAY[10, 1, 2, 3, 5, 6, 11, 12, 13, 14, 15, 16, 17, 18, 19, 4])
  LOOP
    SELECT array_agg(right(l.id::text, 12)::integer ORDER BY l.ordinality) INTO ids
    FROM public.cold_outreach_candidate_page(site, NULL, channels, NULL, NULL, 30) WITH ORDINALITY l;
    IF ids IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'Channels %: expected %, got %', channels, expected, ids;
    END IF;
  END LOOP;

  SELECT array_agg(right(l.id::text, 12)::integer ORDER BY l.ordinality) INTO ids
  FROM public.cold_outreach_candidate_page(site, ARRAY[segment], ARRAY['email'], NULL, NULL, 30) WITH ORDINALITY l;
  IF ids IS DISTINCT FROM ARRAY[1, 2, 12, 13, 14] THEN RAISE EXCEPTION 'Segment selection: %', ids; END IF;
  IF EXISTS (SELECT 1 FROM public.cold_outreach_candidate_page(site, '{}'::uuid[], ARRAY['email'], NULL, NULL, 30))
  THEN RAISE EXCEPTION 'An empty segment list must not mean all segments'; END IF;

  SELECT array_agg(right(l.id::text, 12)::integer ORDER BY l.ordinality) INTO ids
  FROM public.cold_outreach_candidate_page(site, NULL, ARRAY['email'], NULL, NULL, 3) WITH ORDINALITY l;
  IF ids IS DISTINCT FROM ARRAY[10, 1, 2, 12] THEN RAISE EXCEPTION 'First page/lookahead: %', ids; END IF;

  -- Advance with the last consumed row, not the lookahead. Several later rows
  -- share its timestamp, and another is one microsecond later with a lower ID.
  SELECT l.created_at, l.id INTO cursor_at, cursor_id
  FROM public.cold_outreach_candidate_page(site, NULL, ARRAY['email'], NULL, NULL, 3) WITH ORDINALITY l
  WHERE l.ordinality = 3;
  SELECT array_agg(right(l.id::text, 12)::integer ORDER BY l.ordinality) INTO ids
  FROM public.cold_outreach_candidate_page(site, NULL, ARRAY['email'], cursor_at, cursor_id, 3) WITH ORDINALITY l;
  IF ids IS DISTINCT FROM ARRAY[12, 13, 14, 4] THEN RAISE EXCEPTION 'Second page/lookahead: %', ids; END IF;

  SELECT array_agg(right(l.id::text, 12)::integer ORDER BY l.ordinality) INTO ids
  FROM public.cold_outreach_candidate_page(site, NULL, ARRAY['email'], cursor_at, '00000000-0000-0000-0000-000000000014', 3) WITH ORDINALITY l;
  IF ids IS DISTINCT FROM ARRAY[4] THEN RAISE EXCEPTION 'Final page: %', ids; END IF;
  IF EXISTS (SELECT 1 FROM public.cold_outreach_candidate_page(site, NULL, ARRAY['email'], '2026-01-01 00:00:00.123457Z', '00000000-0000-0000-0000-000000000004', 3))
  THEN RAISE EXCEPTION 'Cursor at final row must return an empty page'; END IF;
  IF EXISTS (SELECT 1 FROM public.cold_outreach_candidate_page(site, NULL, ARRAY['email'], cursor_at, NULL, 30))
     OR EXISTS (SELECT 1 FROM public.cold_outreach_candidate_page(site, NULL, ARRAY['email'], NULL, cursor_id, 30))
  THEN RAISE EXCEPTION 'A partial cursor must not restart the scan'; END IF;

  SELECT array_agg(right(l.id::text, 12)::integer ORDER BY l.ordinality) INTO ids
  FROM public.cold_outreach_candidate_page(big_site, NULL, ARRAY['email'], NULL, NULL, 30) WITH ORDINALITY l;
  IF ids IS DISTINCT FROM ARRAY(SELECT generate_series(101, 131)) THEN
    RAISE EXCEPTION 'Expected 30 candidates plus one lookahead, got %', ids;
  END IF;
END
$test$;
ROLLBACK;