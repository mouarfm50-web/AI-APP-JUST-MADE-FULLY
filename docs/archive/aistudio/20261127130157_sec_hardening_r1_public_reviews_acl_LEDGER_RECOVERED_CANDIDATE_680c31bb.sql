-- CRAFTSMEN MARKETPLACE — SEC-HARDENING-R1 — PUBLIC_REVIEWS MIGRATION CANDIDATE V3P1
-- Scope: anon/authenticated relation-level client DML on public.public_reviews only.
-- Artifact disposition is determined by the exact SHA-256 and target-scoped receipts,
-- not by this comment. The same byte identity must be qualified in a disposable Lab
-- before it can be considered for Makers Production.
-- Intended eventual route: exact Makers Production through the R21 canonical Windows
-- PowerShell + pinned Supabase CLI + supabase/migrations chain, after Lab qualification,
-- live-ledger reconciliation, a matching explicit remote dry-run, and recovery checks.
-- Do not execute via SQL Editor, connector SQL, or ad-hoc/manual Production queries.
-- This is versioned migration content, not a troubleshooting script.
--
-- The live Makers owner/grantor snapshot confirms public.public_reviews is owned
-- and its existing client grants were issued by postgres. This is within the
-- currently available database-owner execution lane. The separate PostGIS
-- spatial_ref_sys object is excluded from this SQL because its owner/grantor is
-- supabase_admin and the current postgres role cannot SET ROLE to that owner or
-- revoke the owner's grants. See SPATIAL_REF_SYS_OWNER_AND_SUPPORT_ROUTE.md.
--
-- PostgreSQL 17 REVOKE ON TABLE removes corresponding column-level privileges
-- as well; V3 verifies effective column privileges explicitly, plus uses
-- EXPLAIN-only negative role probes in the Lab runner.

BEGIN;
DO $preflight$
DECLARE
    v_view_definition text;
    v_view_columns text[];
    v_policy_names text[];
BEGIN
    IF pg_catalog.to_regclass('public.public_reviews') IS NULL
       OR pg_catalog.to_regclass('public.reviews') IS NULL THEN
        RAISE EXCEPTION 'R1_STOP: public.public_reviews or public.reviews is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        WHERE c.oid='public.public_reviews'::regclass
          AND c.relkind='v'
          AND c.relowner='postgres'::regrole
          AND c.reloptions @> ARRAY['security_invoker=false','security_barrier=true']::text[]
    ) THEN
        RAISE EXCEPTION 'R1_STOP: public_reviews kind/owner/security options drifted';
    END IF;

    SELECT pg_catalog.array_agg(a.attname::text ORDER BY a.attnum)
      INTO v_view_columns
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid='public.public_reviews'::regclass
      AND a.attnum>0 AND NOT a.attisdropped;
    IF v_view_columns IS DISTINCT FROM ARRAY['id','match_id','craftsman_id','rating','comment','created_at']::text[] THEN
        RAISE EXCEPTION 'R1_STOP: public_reviews column shape drifted: %',v_view_columns;
    END IF;

    SELECT pg_catalog.lower(pg_catalog.regexp_replace(
               pg_catalog.pg_get_viewdef('public.public_reviews'::regclass,true),
               '[[:space:]]+','','g')) INTO v_view_definition;
    v_view_definition := pg_catalog.replace(v_view_definition,'public.','');
    v_view_definition := pg_catalog.replace(v_view_definition,';','');
    IF v_view_definition IS DISTINCT FROM
       'selectid,match_id,craftsman_id,rating,comment,created_atfromreviewsrwhereis_visible=true' THEN
        RAISE EXCEPTION 'R1_STOP: public_reviews definition drifted: %',v_view_definition;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        WHERE c.oid='public.reviews'::regclass
          AND c.relkind='r' AND c.relowner='postgres'::regrole
          AND c.relrowsecurity IS TRUE
    ) THEN
        RAISE EXCEPTION 'R1_STOP: reviews base table owner/kind/RLS differs from the inspected baseline';
    END IF;

    SELECT pg_catalog.array_agg(p.policyname::text ORDER BY p.policyname)
      INTO v_policy_names
    FROM pg_catalog.pg_policies p
    WHERE p.schemaname='public' AND p.tablename='reviews';
    IF v_policy_names IS DISTINCT FROM ARRAY[
       'reviews_admin_all','reviews_insert_customer','reviews_select_own_or_admin'
    ]::text[] THEN
        RAISE EXCEPTION 'R1_STOP: reviews policy set drifted: %',v_policy_names;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
        WHERE t.tgrelid='public.reviews'::regclass
          AND t.tgname='trg_validate_review_participants'
          AND t.tgenabled='O' AND NOT t.tgisinternal
          AND p.proname='validate_review_participants'
    ) THEN
        RAISE EXCEPTION 'R1_STOP: review participant-validation trigger missing/disabled/rebound';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='anon')
       OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='authenticated') THEN
        RAISE EXCEPTION 'R1_STOP: expected client roles are missing';
    END IF;

    -- Confirm the intended revoker is the actual view owner before changing grants.
    IF NOT pg_catalog.pg_has_role(current_user,'postgres','USAGE') THEN
        RAISE EXCEPTION 'R1_STOP: execution role cannot act as the public_reviews owner';
    END IF;
END;
$preflight$;
REVOKE ALL PRIVILEGES ON TABLE public.public_reviews FROM anon, authenticated;
GRANT SELECT ON TABLE public.public_reviews TO anon, authenticated;
DO $postcondition$
DECLARE
    v_role text;
    v_privilege text;
BEGIN
    FOREACH v_role IN ARRAY ARRAY['anon','authenticated'] LOOP
        IF NOT pg_catalog.has_table_privilege(v_role,'public.public_reviews','SELECT') THEN
            RAISE EXCEPTION 'R1_POSTCONDITION_FAILED: % lost SELECT on public_reviews',v_role;
        END IF;

        FOREACH v_privilege IN ARRAY ARRAY[
            'INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'
        ] LOOP
            IF pg_catalog.has_table_privilege(v_role,'public.public_reviews',v_privilege) THEN
                RAISE EXCEPTION 'R1_POSTCONDITION_FAILED: % retains table-level % on public_reviews',v_role,v_privilege;
            END IF;
        END LOOP;

        FOREACH v_privilege IN ARRAY ARRAY['INSERT','UPDATE','REFERENCES'] LOOP
            IF pg_catalog.has_any_column_privilege(v_role,'public.public_reviews',v_privilege) THEN
                RAISE EXCEPTION 'R1_POSTCONDITION_FAILED: % retains effective column-level % on public_reviews',v_role,v_privilege;
            END IF;
        END LOOP;
    END LOOP;

    FOREACH v_privilege IN ARRAY ARRAY[
        'SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'
    ] LOOP
        IF NOT pg_catalog.has_table_privilege('service_role','public.public_reviews',v_privilege) THEN
            RAISE EXCEPTION 'R1_POSTCONDITION_FAILED: service_role lost expected % on public_reviews',v_privilege;
        END IF;
    END LOOP;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                   WHERE c.oid='public.reviews'::regclass AND c.relrowsecurity IS TRUE) THEN
        RAISE EXCEPTION 'R1_POSTCONDITION_FAILED: reviews RLS changed';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                   WHERE c.oid='public.public_reviews'::regclass
                     AND c.relowner='postgres'::regrole
                     AND c.reloptions @> ARRAY['security_invoker=false','security_barrier=true']::text[]) THEN
        RAISE EXCEPTION 'R1_POSTCONDITION_FAILED: public_reviews owner/security options changed';
    END IF;
END;
$postcondition$;
COMMIT;
-- Expected postcondition: anon/authenticated SELECT=true; all table-level
-- DML/MAINTAIN=false; effective column INSERT/UPDATE/REFERENCES=false.
-- Base reviews RLS, policy set, trigger, view definition/options and service_role
-- grants are not intentionally changed.