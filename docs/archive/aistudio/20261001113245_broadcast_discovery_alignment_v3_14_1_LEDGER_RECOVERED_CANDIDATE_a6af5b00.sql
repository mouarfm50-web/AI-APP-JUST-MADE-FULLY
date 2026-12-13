-- ============================================================================
-- CRAFTSMEN MARKETPLACE — BROADCAST / DISCOVERY ALIGNMENT
-- PRODUCTION CANDIDATE Version: 3.14.1
-- ============================================================================
-- Purpose: dependency-safe server-only canonical eligibility, safe authenticated
--          Job Card discovery, bounded durable JOB_AVAILABLE fanout, full
--          publish-RPC alignment against the verified baseline, and hardened
--          contract/security verification.
--
-- EXECUTION STATUS
--   * LAB: VERIFIED for the documented correctness, regression, cleanup, and
--          Lab performance checks listed below.
--   * PRODUCTION: NOT APPLIED by this artifact and NOT automatically deployed.
--   * Production inspection on 2026-10-01 was READ-ONLY and is recorded below.
--   * Any Production mutation remains a separate, explicit human-controlled
--     deployment step.
--
-- PHASE 0 is intentionally outside BEGIN/COMMIT because PostgreSQL does not
-- allow CREATE INDEX CONCURRENTLY inside a transaction block.
--
-- This artifact was first executed against the intended Lab database, then
-- verified. Before Production application, run the mandatory lint again and
-- review the Production boundary snapshot + remaining gates below.
--
-- ============================================================================
-- v3.14.1 DOCUMENTATION / VERIFICATION UPDATES
--   [DOC-1] O.5 TRUE CONCURRENT ACCEPT RACE: VERIFIED in Lab. Two funded,
--           eligible craftsmen raced on the same Job; exactly one Match and
--           one MATCH financial operation were committed, while the loser
--           returned INVALID_JOB_STATE after the Job lock was won.
--   [DOC-2] LAB VERIFICATION STATUS: updated to reflect the evidence actually
--           executed in the Lab. Items formerly marked pending below are now
--           classified as verified, not-yet-verified, or separately gated.
--   [DOC-3] PUSH DELIVERY LIMITATION: JOB_AVAILABLE notification creation and
--           critical allowlisting were verified, but real FCM/provider delivery
--           was not executed because the Lab fixture users had no registered
--           user_push_devices rows.
--   [DOC-4] PROMOTION-CREDIT LIMITATION: canonical credit-aware eligibility
--           remains implemented, but partial/full craftsman-credit runtime
--           scenarios were not exercised end-to-end in this Lab.
--   [DOC-5] LAB PERFORMANCE EVIDENCE: EXPLAIN/ANALYZE was executed against
--           public.broadcast_jobs with an authenticated eligible Craftsman,
--           and the synchronous fanout trigger was benchmarked with 100 rolled-
--           back samples. See the performance section near the end. This does
--           NOT establish a Production SLA or production-scale capacity limit.
--   [DOC-6] PRODUCTION BOUNDARY SNAPSHOT: read-only inspection on 2026-10-01
--           found the existing public.broadcast_jobs view in Production, but
--           the v3.14.1 eligibility helper, bounded recipient helper, broadcast
--           trigger function, broadcast audit trigger, geography-expression
--           GIST index, and job_broadcast_notification_fanout_limit setting
--           were not present there. Production therefore remains pre-v3.14.1
--           for this alignment surface.
--
-- v3.14 CHANGES
-- ============================================================================
--   [FIX-15] P0 BLOCKER (latent since v3.8): the §9.7 assertion
--            position('p_limit integer' IN prosrc) always failed, because
--            pg_proc.prosrc is the function BODY, not the CREATE-statement
--            signature. 'p_limit integer' is a parameter-list token that
--            never appears in the body; the body only contains COALESCE
--            (p_limit, 500). The check therefore raised
--            BROADCAST_RECIPIENT_ERROR and rolled back the entire migration.
--            Fixed to position('p_limit' IN prosrc): an identifier token that
--            IS in the body, is whitespace-independent, and proves the clamp
--            actually consumes the caller-supplied limit. The (uuid,integer)
--            signature itself is already pinned by the regprocedure cast in
--            the WHERE clause of the catalog lookup.
--   [FIX-16] P1 CONFIGURATION PRE-VALIDATION GAP (introduced by the v3.4
--            alignment lineage): section F originally validated
--            match_fee_customer_egp, job_open_window_minutes and
--            match_radius_meters, while the strict section-M gate additionally
--            reads match_fee_craftsman_egp and re-validates the radius range.
--            The missing F validation meant malformed craftsman-fee settings
--            could be discovered only after the reservation/job-operation
--            writes, creating an avoidable post-write error path.
--            Fixed by validating in section F, BEFORE any write, the exact
--            configuration the canonical projection reads under strict mode:
--            match_fee_craftsman_egp (shape + range + 2dp) and
--            match_radius_meters (range).
--            IMPORTANT: this pre-validation is defensive and improves failure
--            locality; it does NOT assume an immutable READ COMMITTED snapshot
--            between statements. Section M remains a strict re-check. If a
--            later committed settings change makes section M raise CONFIG_ERROR,
--            the function's outer PL/pgSQL EXCEPTION handler rolls back the
--            earlier writes made by this function before persisting the failure
--            audit and returning the whitelisted error.
--   [FIX-17] Corrected verification language and regression-test comments so
--            they test actual transaction rollback semantics instead of claiming
--            that a whitelisted PL/pgSQL exception can commit partial writes.
--
-- CARRIED FROM v3.12
--   [FIX-1]  Runtime fanout-setting read lives INSIDE the broadcast
--            exception-isolated region; malformed admin settings yield an
--            audited broadcast failure, never a financial publish rollback.
--            The limit is read once and passed explicitly, so the recipient
--            projection takes no row lock and its STABLE is honest.
--   [FIX-2]  GREATEST/LEAST/POSITION are SQL grammar constructs, never
--            schema-qualified anywhere in this artifact.
--   [FIX-3]  Self-verification validates the named wrapper +
--            ELIGIBILITY_BOUNDARY_MARKER boundary and the documented OPEN
--            response shape (no false negatives against the wrapper design).
--   [FIX-4]  Dead locals removed (v_locked, v_job_region_id).
--   [FIX-5]  BROADCAST_JOB_NOT_OPEN carries its own reason code.
--   [FIX-6]  v_eligible_total is bigint, matching count(*) OVER ().
--   [FIX-7]  Negative substring checks for the qualified keyword forms (a
--            positive check for the bare form cannot distinguish it from
--            the qualified one, because the bare form is a substring).
--   [FIX-8]  Whole-artifact SOURCE_ERROR guard over every created function.
--   [FIX-9]  The "internal key must not be client-readable" assertion reads
--            the REAL policy from pg_policies.
--   [FIX-10] provolatile is read as text.
--   [FIX-11] eligibility_boundary is stamped on every publish outcome.
--   [FIX-12] No p.proconfig / search_path assertions exist: the stored
--            spelling of an empty GUC value is an internal rendering detail,
--            this assertion class broke the migration twice, and it adds no
--            security value beyond the DDL-visible SET search_path = ''.
--            Verified by eye in post-exec #4.
--   [FIX-13] The CI lint is tokenized so it cannot self-match on its own
--            documentation comments.
--   [FIX-14] v_failure_code is defaulted only on the failure path.
--
-- ============================================================================
-- MANDATORY PRE-FLIGHT LINT
-- ============================================================================
-- Run this before executing. It is the ONLY guard that covers DO blocks,
-- because DO blocks are not rows in pg_proc and therefore cannot be
-- inspected by an in-database assertion.
--
--   for token in greatest least position; do
--     grep -nE "pg_catalog[[:space:]]*\\.[[:space:]]*${token}[[:space:]]*\\(" v3.14.1.sql \
--       && { echo "BLOCKER: SQL grammar construct is schema-qualified: ${token}"; exit 1; }
--   done
--   echo "lint ok"
--
-- ============================================================================
-- NOT ADDRESSED HERE (open, tracked separately)
-- ============================================================================
--   * No admin bootstrap exists. profiles_insert_own forbids role='admin',
--     so every *_admin_all policy is currently unsatisfiable and Part J of
--     the specification is inert. This blocks the whole craftsmen review
--     cycle, which in turn blocks APPROVED craftsmen and therefore blocks
--     matching entirely.
--   * No lock_timeout on the publish transaction. It holds the customer
--     wallet FOR UPDATE plus a share lock per eligible craftsman device row
--     for the duration of the synchronous fanout. Requires a measured
--     p95/p99 benchmark before the fanout cap is tuned.
--   * private.auth_can_discover_job still performs the money aggregations
--     and is evaluated per row by job_photos_select. Making it money-free
--     is a pending product decision.
--
-- ============================================================================
-- LAB VERIFICATION STATUS — V3.14.1
-- ============================================================================
-- VERIFIED IN THIS LAB
--   1) Canonical financial eligibility: sufficient-balance craftsmen included;
--      zero-balance AVAILABLE craftsman excluded.
--   2) Publish with eligible craftsmen: OPEN + reservation + JOB_AVAILABLE
--      notification fanout + success audit.
--   3) No-eligible publish: EXPIRED + RELEASED reservation + no JOB_AVAILABLE.
--   4) Publish idempotency: replay returns the original snapshot without a
--      second reservation/financial operation.
--   5) Accept idempotency: replay returns the same Match without duplicate
--      Match or ledger effects.
--   6) Fanout cap: eligible_total remains 2 while queued notifications are
--      capped to 1 and audited as BROADCAST_TRUNCATED.
--   7) Broadcast fail-soft: malformed fanout configuration leaves financial
--      publish committed and records JOB_BROADCAST_FAILED.
--   8) Discovery alignment: an eligible craftsman can discover a Job even
--      when notification fanout did not include that craftsman; an ineligible
--      craftsman cannot discover it.
--   9) TRUE concurrent Accept race with TWO funded eligible craftsmen:
--      exactly one Match + one MATCH operation; second accept ->
--      INVALID_JOB_STATE; exactly two MATCH_FEE ledger rows.
--   10) Lab cleanup invariant: zero expired OPEN jobs, zero ACTIVE reservations,
--       zero ACTIVE reservations attached to EXPIRED jobs; fanout limit restored
--       to 500.
--   11) NULL-auth discovery negative: auth_can_discover_job => FALSE and the
--       broadcast Job Card feed => zero rows without a JWT subject.
--   12) Missing-job discovery negative: auth_can_discover_job => FALSE for a
--       real authenticated Craftsman when the requested Job UUID does not exist.
--   13) Malformed craftsman fee: CONFIG_ERROR before reservation/financial
--       writes; Job remained DRAFT and the setting was restored.
--   14) Malformed radius: CONFIG_ERROR before reservation/financial writes;
--       Job remained DRAFT and the setting was restored.
--   15) EXPLAIN (ANALYZE, BUFFERS) against public.broadcast_jobs under an
--       authenticated eligible Craftsman.
--   16) 100-sample synchronous fanout benchmark with transaction rollback.
--
-- REMAINING LIMITATIONS / GATES
--   A) Real FCM/provider delivery: not executed because the Lab fixture users
--      had no user_push_devices rows. Notification creation/allowlisting was
--      verified separately; this is a provider-delivery limitation only.
--   B) Promotion-credit runtime paths: partial/full craftsman-credit scenarios
--      were not exercised end-to-end in this Lab.
--   C) Production-scale / contended performance: the Lab benchmark is evidence
--      for the tested workload only and does not establish a Production SLA,
--      capacity ceiling, or final fanout-cap tuning decision.
--   D) Production application: v3.14.1 has not been applied to Production.
--
-- RETAINED, DELIBERATELY
--   * Purchasing ability IS part of canonical broadcast eligibility
--     (documented product/spec decision, stamped into audit payloads as
--     eligibility_boundary).
--   * The synchronous fanout cap is a transaction-availability safety cap
--     only. Canonical financial eligibility and public.broadcast_jobs
--     remain unbounded and authoritative.
--   * No geography '&&' prefilter: '&&' is undefined for geography, and a
--     naive geometry bbox prefilter would be UNSOUND (it would exclude
--     in-radius points whose bounding boxes do not overlap). ST_DWithin on
--     geography is authoritative; the geography-expression GIST index is
--     the access path.
--   * The full publish-RPC replacement: the verified Production baseline
--     has no stable Part-3B marker, so a blind string patch would be less
--     safe than the already-reviewed full alignment. Regions A-E, G-L, N-P
--     are the verified baseline; F additionally carries the [FIX-16]
--     pre-write validation; M carries the alignment boundary.
-- ============================================================================


-- ============================================================================
-- PHASE 0a — MANUAL REMEDIATION FOR A PREVIOUSLY FAILED CONCURRENT BUILD
-- ============================================================================
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS will not replace an already-existing
-- INVALID index with the same name. If a previous attempt left
-- idx_craftsman_base_location_geog invalid/not-ready, inspect it first:
--
--   SELECT indexrelid::regclass, indisready, indisvalid,
--          pg_catalog.pg_get_indexdef(indexrelid)
--   FROM pg_catalog.pg_index
--   WHERE indexrelid = 'public.idx_craftsman_base_location_geog'::regclass;
--
-- Recovery is intentionally manual because DROP INDEX CONCURRENTLY cannot be
-- executed safely inside a transaction/DO block:
--
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_craftsman_base_location_geog;
--
-- Then rerun this artifact from PHASE 0.
-- ============================================================================


-- ============================================================================
-- PHASE 0 — GEOGRAPHY INDEX (SAFE FOR LAB / PRODUCTION)
-- ============================================================================
-- Existing idx_craftsman_base_location is a GIST over geometry. The canonical
-- distance predicate uses geography, so a geography-expression GIST index is
-- required for the hot discovery/broadcast path.
-- ============================================================================
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_craftsman_base_location_geog
ON public.craftsman_profiles
USING gist ((base_location::public.geography))
WHERE base_location IS NOT NULL;
-- ============================================================================
-- PHASE 1 — TRANSACTIONAL ALIGNMENT
-- ============================================================================
BEGIN;
-- ============================================================================
-- 0. PREFLIGHT / BASELINE DRIFT CHECKS
-- ============================================================================
DO $preflight$
DECLARE
    v_constraint       text;
    v_constraint_types text[];
    v_index_ready      boolean;
    v_index_valid      boolean;
    v_index_def        text;
BEGIN
    IF to_regclass('public.jobs') IS NULL
       OR to_regclass('public.craftsman_profiles') IS NULL
       OR to_regclass('public.craftsman_work_areas') IS NULL
       OR to_regclass('public.wallets') IS NULL
       OR to_regclass('public.wallet_ledgers') IS NULL
       OR to_regclass('public.customer_reservations') IS NULL
       OR to_regclass('public.promotion_credits') IS NULL
       OR to_regclass('public.promotions') IS NULL
       OR to_regclass('public.notifications') IS NULL
       OR to_regclass('public.audit_logs') IS NULL
       OR to_regclass('public.platform_settings') IS NULL
    THEN
        RAISE EXCEPTION
            'SCHEMA_ERROR: one or more required production tables are missing';
    END IF;

    IF to_regprocedure('public.publish_job_with_reservation(uuid,text)') IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: public.publish_job_with_reservation(uuid,text) is missing';
    END IF;

    IF to_regprocedure('private.auth_can_discover_job(uuid)') IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.auth_can_discover_job(uuid) is missing';
    END IF;

    IF to_regprocedure(
        'private.enqueue_notification(uuid,text,text,text,text,text,jsonb)'
    ) IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.enqueue_notification(...) is missing';
    END IF;

    IF to_regprocedure('private.critical_push_notification_types()') IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.critical_push_notification_types() is missing';
    END IF;

    IF to_regprocedure(
        'private.get_integer_platform_setting(text,integer,integer)'
    ) IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.get_integer_platform_setting(text,integer,integer) is missing';
    END IF;

    -- The batch fanout relies on this partial unique index for dedupe.
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
        WHERE i.indrelid = 'public.notifications'::regclass
          AND idx.relname = 'uq_notifications_user_dedupe_key'
          AND i.indisunique
          AND i.indisvalid
          AND i.indpred IS NOT NULL
          AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '%(user_id, dedupe_key)%'
    ) THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: notifications dedupe unique index is missing/invalid; batch JOB_AVAILABLE fanout cannot preserve the enqueue_notification contract';
    END IF;

    SELECT pg_catalog.pg_get_constraintdef(c.oid, true)
    INTO v_constraint
    FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'public.notifications'::regclass
      AND c.conname = 'notifications_type_known'
      AND c.contype = 'c';

    IF v_constraint IS NULL THEN
        RAISE EXCEPTION
            'CONSTRAINT_DRIFT: public.notifications.notifications_type_known is missing';
    END IF;

    -- Semantic member-set validation (not exact-text matching): accepts both
    -- the pre-migration 7-type set and the post-migration 8-type set, so the
    -- artifact is re-runnable.
    SELECT COALESCE(pg_catalog.array_agg(m[1] ORDER BY m[1]), ARRAY[]::text[])
    INTO v_constraint_types
    FROM pg_catalog.regexp_matches(
        v_constraint,
        $$'([^']+)'::text$$,
        'g'
    ) AS r(m);

    IF v_constraint_types IS DISTINCT FROM ARRAY[
        'CORRECTION_REQUIRED',
        'JOB_AVAILABLE',
        'JOB_EXPIRED',
        'KYC_APPROVED',
        'KYC_REJECTED',
        'KYC_SUBMITTED',
        'KYC_SUSPENDED',
        'MATCH_CREATED'
    ]::text[]
       AND v_constraint_types IS DISTINCT FROM ARRAY[
        'CORRECTION_REQUIRED',
        'JOB_EXPIRED',
        'KYC_APPROVED',
        'KYC_REJECTED',
        'KYC_SUBMITTED',
        'KYC_SUSPENDED',
        'MATCH_CREATED'
    ]::text[]
    THEN
        RAISE EXCEPTION
            'CONSTRAINT_DRIFT: notifications_type_known contains an unexpected notification-type set: %',
            v_constraint_types;
    END IF;

    SELECT i.indisready, i.indisvalid, pg_catalog.pg_get_indexdef(i.indexrelid)
    INTO v_index_ready, v_index_valid, v_index_def
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    WHERE i.indrelid = 'public.craftsman_profiles'::regclass
      AND idx.relname = 'idx_craftsman_base_location_geog';

    IF v_index_ready IS DISTINCT FROM TRUE
       OR v_index_valid IS DISTINCT FROM TRUE
    THEN
        RAISE EXCEPTION
            'INDEX_ERROR: idx_craftsman_base_location_geog is missing/invalid/not ready. Run PHASE 0a (DROP INDEX CONCURRENTLY), then PHASE 0 again.';
    END IF;

    IF position('base_location' IN pg_catalog.lower(COALESCE(v_index_def, ''))) = 0
       OR position('geography'   IN pg_catalog.lower(COALESCE(v_index_def, ''))) = 0
    THEN
        RAISE EXCEPTION
            'INDEX_ERROR: idx_craftsman_base_location_geog does not match the required geography expression: %',
            v_index_def;
    END IF;
END;
$preflight$;
-- ============================================================================
-- 0.1. RUNTIME CONFIG — SYNCHRONOUS JOB_AVAILABLE FANOUT SAFETY CAP
-- ============================================================================
-- Seeded at 500 for the current Lab. Admin-controlled through the existing
-- platform_settings table; server-side bounds 1..5000 are enforced by the
-- reader. Existing configured values are preserved.
--
-- DELIBERATELY server-only: this key is NOT added to the
-- platform_settings_read client policy, and §9.6 asserts against the real
-- policy definition. Clients have no need for it; admins read it via
-- platform_settings_admin_all.
-- ============================================================================
INSERT INTO public.platform_settings (
    key,
    value,
    description,
    updated_by
)
VALUES (
    'job_broadcast_notification_fanout_limit',
    '500'::jsonb,
    'Maximum synchronous JOB_AVAILABLE notification fanout per publish transaction; safety cap only, not an eligibility cap.',
    NULL
)
ON CONFLICT (key) DO NOTHING;
DO $runtime_config_verify$
DECLARE
    v_fanout_limit integer;
BEGIN
    v_fanout_limit := private.get_integer_platform_setting(
        'job_broadcast_notification_fanout_limit',
        1,
        5000
    );

    IF v_fanout_limit < 1 OR v_fanout_limit > 5000 THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: job_broadcast_notification_fanout_limit must be between 1 and 5000';
    END IF;
END;
$runtime_config_verify$;
-- ============================================================================
-- 1. CANONICAL FINANCIAL BROADCAST / DISCOVERY PROJECTION
--
-- NOTE: greatest/least/position are intentionally UNQUALIFIED everywhere in
-- this artifact. They are SQL grammar constructs, not catalog functions.
-- Only genuine catalog entries carry the pg_catalog. prefix.
--
-- Non-locking and read-only: this projection never reserves, consumes or
-- charges money. private.accept_job_match_core() remains authoritative under
-- its own lock chain.
-- ============================================================================
CREATE OR REPLACE FUNCTION private.get_broadcast_eligible_craftsmen(
    p_job_ids uuid[] DEFAULT NULL,
    p_craftsman_id uuid DEFAULT NULL,
    p_scope_all_craftsmen boolean DEFAULT false,
    p_strict boolean DEFAULT false
)
RETURNS TABLE (
    job_id uuid,
    craftsman_id uuid,
    distance_meters double precision,
    available_balance numeric(12,2),
    promotion_credit_id uuid,
    promotion_coverage_amount numeric(12,2),
    net_craftsman_fee numeric(12,2)
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_fee_setting    jsonb;
    v_radius_setting jsonb;
    v_fee_raw        numeric;
    v_craftsman_fee  numeric(12,2);
    v_radius_meters  double precision;
    v_now            timestamptz := pg_catalog.now();
BEGIN
    -- Closed by default: a NULL craftsman scope must be explicit, otherwise
    -- the projection would widen to EVERY craftsman.
    IF p_craftsman_id IS NULL AND p_scope_all_craftsmen IS NOT TRUE THEN
        RETURN;
    END IF;

    ------------------------------------------------------------------
    -- Configuration (MVCC reads, never locked)
    ------------------------------------------------------------------
    SELECT ps.value INTO v_fee_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'match_fee_craftsman_egp';

    SELECT ps.value INTO v_radius_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'match_radius_meters';

    IF v_fee_setting IS NULL
       OR (v_fee_setting #>> '{}') !~ '^[0-9]+(\.[0-9]+)?$'
    THEN
        IF p_strict THEN
            RAISE EXCEPTION
                'CONFIG_ERROR: platform setting match_fee_craftsman_egp is missing or invalid';
        END IF;
        RETURN;
    END IF;

    v_fee_raw := (v_fee_setting #>> '{}')::numeric;

    IF v_fee_raw < 0
       OR v_fee_raw > 9999999999.99
       OR pg_catalog.round(v_fee_raw, 2) <> v_fee_raw
    THEN
        IF p_strict THEN
            RAISE EXCEPTION
                'CONFIG_ERROR: match_fee_craftsman_egp must be a non-negative NUMERIC(12,2) value';
        END IF;
        RETURN;
    END IF;

    v_craftsman_fee := v_fee_raw::numeric(12,2);

    IF v_radius_setting IS NULL
       OR (v_radius_setting #>> '{}') !~ '^[0-9]+(\.[0-9]+)?$'
    THEN
        IF p_strict THEN
            RAISE EXCEPTION
                'CONFIG_ERROR: platform setting match_radius_meters is missing or invalid';
        END IF;
        RETURN;
    END IF;

    v_radius_meters := (v_radius_setting #>> '{}')::double precision;

    IF v_radius_meters < 0 OR v_radius_meters > 100000000 THEN
        IF p_strict THEN
            RAISE EXCEPTION
                'CONFIG_ERROR: match_radius_meters is out of supported range';
        END IF;
        RETURN;
    END IF;

    -- A missing job is not an error on the read path; on the strict path the
    -- caller already holds the job row, so this is a genuine invariant
    -- violation.
    IF p_job_ids IS NOT NULL
       AND NOT EXISTS (
           SELECT 1 FROM public.jobs j WHERE j.id = ANY (p_job_ids)
       )
    THEN
        IF p_strict THEN
            RAISE EXCEPTION 'JOB_NOT_FOUND: none of the requested jobs exist';
        END IF;
        RETURN;
    END IF;

    RETURN QUERY
    WITH open_jobs AS (
        SELECT
            j.id,
            j.craft_id,
            j.region_id,
            j.location::public.geography AS geog
        FROM public.jobs j
        WHERE j.status = 'OPEN'
          AND j.expires_at IS NOT NULL
          AND j.expires_at > v_now
          AND (
              p_job_ids IS NULL
              OR j.id = ANY (p_job_ids)
          )
    ),

    -- (craftsman_id, region_id) is the PK of craftsman_work_areas, so no
    -- duplicate (job, craftsman) pair can be produced.
    eligible_pairs AS (
        SELECT
            oj.id AS job_id,
            cp.id AS craftsman_id,
            public.ST_Distance(
                cp.base_location::public.geography,
                oj.geog
            ) AS distance_meters
        FROM open_jobs oj
        JOIN public.craftsman_work_areas cwa
          ON cwa.region_id = oj.region_id
        JOIN public.craftsman_profiles cp
          ON cp.id = cwa.craftsman_id
         AND cp.kyc_status = 'APPROVED'
         AND cp.is_available = TRUE
         AND cp.primary_craft_id = oj.craft_id
         AND cp.base_location IS NOT NULL
         AND (
                cp.id = p_craftsman_id
                OR (
                    p_craftsman_id IS NULL
                    AND p_scope_all_craftsmen = TRUE
                )
            )
         AND public.ST_DWithin(
                cp.base_location::public.geography,
                oj.geog,
                v_radius_meters
            )
        JOIN public.profiles pr
          ON pr.id = cp.id
         AND pr.role = 'craftsman'
    ),

    candidate_craftsmen AS (
        SELECT DISTINCT ep.craftsman_id
        FROM eligible_pairs ep
    ),

    -- No operational wallet == not operationally eligible.
    candidate_wallets AS (
        SELECT cc.craftsman_id, w.id AS wallet_id
        FROM candidate_craftsmen cc
        JOIN public.wallets w ON w.user_id = cc.craftsman_id
    ),

    -- Aggregated ONCE per wallet, not once per (job, craftsman) pair.
    book_by_wallet AS (
        SELECT
            cw.wallet_id,
            COALESCE(SUM(wl.amount), 0.00)::numeric(12,2) AS book_balance
        FROM candidate_wallets cw
        LEFT JOIN public.wallet_ledgers wl
          ON wl.wallet_id = cw.wallet_id
        GROUP BY cw.wallet_id
    ),

    reserved_by_wallet AS (
        SELECT
            cw.wallet_id,
            COALESCE(SUM(cr.amount), 0.00)::numeric(12,2) AS reserved_balance
        FROM candidate_wallets cw
        LEFT JOIN public.customer_reservations cr
          ON cr.wallet_id = cw.wallet_id
         AND cr.status = 'ACTIVE'
        GROUP BY cw.wallet_id
    ),

    money_by_craftsman AS (
        SELECT
            cw.craftsman_id,
            (
                COALESCE(b.book_balance, 0.00)
                - COALESCE(r.reserved_balance, 0.00)
            )::numeric(12,2) AS available_balance
        FROM candidate_wallets cw
        LEFT JOIN book_by_wallet     b ON b.wallet_id = cw.wallet_id
        LEFT JOIN reserved_by_wallet r ON r.wallet_id = cw.wallet_id
    ),

    -- The craftsman Match fee is global, so the best-fit credit is
    -- job-independent. Ordering mirrors private.accept_job_match_core.
    credit_by_craftsman AS (
        SELECT
            cc.craftsman_id,
            credit.credit_id,
            credit.credit_amount
        FROM candidate_craftsmen cc
        LEFT JOIN LATERAL (
            SELECT
                pc.id AS credit_id,
                pc.amount::numeric(12,2) AS credit_amount
            FROM public.promotion_credits pc
            JOIN public.promotions p ON p.id = pc.promotion_id
            WHERE v_craftsman_fee > 0
              AND pc.user_id = cc.craftsman_id
              AND pc.status = 'ACTIVE'
              AND (pc.expires_at IS NULL OR pc.expires_at >= v_now)
              AND p.status = 'ACTIVE'
              AND p.starts_at <= v_now
              AND (p.ends_at IS NULL   OR p.ends_at   >= v_now)
              AND p.applies_to IN ('CRAFTSMAN', 'BOTH')
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.customer_reservations cr2
                  WHERE cr2.promotion_credit_id = pc.id
                    AND cr2.status = 'ACTIVE'
              )
            ORDER BY
                CASE WHEN pc.amount >= v_craftsman_fee THEN 0 ELSE 1 END,
                pg_catalog.abs(pc.amount - v_craftsman_fee),
                pc.created_at,
                pc.id
            LIMIT 1
        ) credit ON TRUE
    )

    SELECT
        ep.job_id,
        ep.craftsman_id,
        ep.distance_meters,
        mbc.available_balance,
        cbc.credit_id AS promotion_credit_id,
        least(
            v_craftsman_fee,
            COALESCE(cbc.credit_amount, 0.00)
        )::numeric(12,2) AS promotion_coverage_amount,
        (
            v_craftsman_fee
            - least(
                v_craftsman_fee,
                COALESCE(cbc.credit_amount, 0.00)
            )
        )::numeric(12,2) AS net_craftsman_fee
    FROM eligible_pairs ep
    JOIN money_by_craftsman mbc
      ON mbc.craftsman_id = ep.craftsman_id
    LEFT JOIN credit_by_craftsman cbc
      ON cbc.craftsman_id = ep.craftsman_id
    WHERE mbc.available_balance >= (
        v_craftsman_fee
        - least(
            v_craftsman_fee,
            COALESCE(cbc.credit_amount, 0.00)
        )
    );
END;
$function$;
ALTER FUNCTION private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)
FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)
IS 'Canonical financial broadcast/discovery projection. Purchasing ability IS part of eligibility (documented product/spec decision). NULL craftsman scope is closed unless p_scope_all_craftsmen=true. Money state is aggregated once per distinct candidate craftsman. Non-locking; accept_job_match_core remains authoritative.';
-- ============================================================================
-- 1b. NAMED PUBLISH-TIME ELIGIBILITY WRAPPER
-- Server-only. Strict configuration validation, so a settings fault aborts
-- the publish instead of producing a false "no eligible craftsman" outcome.
-- The publish RPC pre-validates in section F every setting this wrapper
-- reads under strict mode, so malformed configuration normally fails before
-- any write. Section M remains a defensive strict re-check; under READ
-- COMMITTED it may still observe a later committed settings change. If that
-- re-check raises, the outer PL/pgSQL EXCEPTION handler rolls back the earlier
-- writes made by this function before persisting the failure audit
-- ([FIX-16]/[FIX-17]).
-- ============================================================================
CREATE OR REPLACE FUNCTION private.published_job_has_eligible_craftsperson(
    p_job_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
    RETURN EXISTS (
        SELECT 1
        FROM private.get_broadcast_eligible_craftsmen(
            ARRAY[p_job_id],  -- job-scoped
            NULL,             -- all craftsmen
            TRUE,             -- scope_all
            TRUE              -- strict
        )
    );
END;
$function$;
ALTER FUNCTION private.published_job_has_eligible_craftsperson(uuid)
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.published_job_has_eligible_craftsperson(uuid)
FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.published_job_has_eligible_craftsperson(uuid)
IS 'Publish-time canonical financial eligibility gate. Strict configuration validation; non-locking/advisory only. Final Accept remains authoritative under its own lock chain. The caller pre-validates the same settings before any write, so this gate cannot raise CONFIG_ERROR post-write.';
-- ============================================================================
-- 2. ALIGNED publish_job_with_reservation() AGAINST CURRENT PRODUCTION BASELINE
-- Full replacement is intentional: the verified Production baseline has no
-- stable surgical Part-3B marker, and this body is the already-reviewed
-- alignment. Regions A-E, G-L, N-P are the verified baseline; region F
-- carries the baseline validation PLUS the [FIX-16] pre-write validation of
-- the settings the section-M gate reads; region M carries the alignment
-- boundary. The pre-write check improves failure locality; it does not replace
-- the defensive section-M re-check or assume an immutable READ COMMITTED
-- snapshot.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.publish_job_with_reservation(
    p_job_id uuid,
    p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    -- Caller / job identity
    v_customer_id UUID := auth.uid();
    v_user_role public.user_role;

    -- Job state
    v_job_status public.job_status;
    v_job_customer_id UUID;
    v_job_craft_id UUID;
    v_craft_active BOOLEAN;

    -- Job timing
    v_published_at TIMESTAMPTZ;
    v_expires_at TIMESTAMPTZ;

    -- Wallet
    v_wallet_id UUID;
    v_book_balance NUMERIC(12, 2);
    v_reserved_balance NUMERIC(12, 2);
    v_available_balance NUMERIC(12, 2);
    v_replay_available_balance NUMERIC(12, 2);

    -- Commercial configuration
    v_fee_setting JSONB;
    v_window_setting JSONB;
    v_radius_setting JSONB;
    v_craftsman_fee_setting JSONB;
    v_customer_fee_raw NUMERIC;
    v_customer_fee NUMERIC(12, 2);
    v_craftsman_fee_raw NUMERIC;
    v_open_window_numeric NUMERIC;
    v_open_window_minutes INT;
    v_has_eligible_craftsman BOOLEAN;

    -- Promotion / reservation
    v_promotion_credit_id UUID;
    v_promotion_credit_amount NUMERIC(12, 2);
    v_promotion_coverage_amount NUMERIC(12, 2) := 0.00;
    v_net_reservation_amount NUMERIC(12, 2);
    v_gross_fee NUMERIC(12, 2);

    -- Created entities
    v_reservation_id UUID;
    v_operation_id UUID;
    v_release_operation_id UUID;

    -- Replay / collision
    v_existing_op RECORD;
    v_replay_reservation_status public.reservation_status;
    v_replay_no_eligible BOOLEAN;
    v_replay_action TEXT;
    v_replay_payload JSONB;

    -- Error envelope
    v_error_code TEXT;
BEGIN
    -- ========================================================================
    -- A. BASIC INPUT / AUTH
    -- ========================================================================
    IF v_customer_id IS NULL THEN
        RAISE EXCEPTION
            'AUTH_REQUIRED: Operation requires authentication';
    END IF;

    IF p_job_id IS NULL THEN
        RAISE EXCEPTION
            'INVALID_JOB_ID: Job id must not be null';
    END IF;

    IF p_idempotency_key IS NULL
       OR btrim(p_idempotency_key) = '' THEN
        RAISE EXCEPTION
            'INVALID_IDEMPOTENCY_KEY: Idempotency key must not be blank';
    END IF;

    IF char_length(p_idempotency_key) > 255 THEN
        RAISE EXCEPTION
            'INVALID_IDEMPOTENCY_KEY: Idempotency key exceeds 255 characters';
    END IF;

    -- ========================================================================
    -- B. ROLE VERIFICATION
    -- ========================================================================
    SELECT p.role
    INTO v_user_role
    FROM public.profiles p
    WHERE p.id = v_customer_id;

    IF v_user_role IS DISTINCT FROM 'customer' THEN
        RAISE EXCEPTION
            'FORBIDDEN_ROLE: Only customers can publish jobs (role: %)',
            v_user_role;
    END IF;

    -- ========================================================================
    -- C. LOCK + VERIFY JOB FIRST  (LOCK STAGE 1: JOB)
    -- ========================================================================
    SELECT
        j.status,
        j.customer_id,
        j.craft_id
    INTO
        v_job_status,
        v_job_customer_id,
        v_job_craft_id
    FROM public.jobs j
    WHERE j.id = p_job_id
    FOR UPDATE;

    IF v_job_status IS NULL THEN
        RAISE EXCEPTION
            'JOB_NOT_FOUND: Job % does not exist', p_job_id;
    END IF;

    IF v_job_customer_id <> v_customer_id THEN
        RAISE EXCEPTION
            'ACCESS_DENIED: Caller is not the owner of this job';
    END IF;

    -- ========================================================================
    -- D. IDEMPOTENCY REPLAY CHECK — AFTER JOB LOCK
    -- ========================================================================
    SELECT
        fo.id,
        fo.operation_type,
        fo.job_id,
        fo.reservation_id
    INTO v_existing_op
    FROM public.financial_operations fo
    WHERE fo.idempotency_key = p_idempotency_key
    LIMIT 1;

    IF v_existing_op.id IS NOT NULL THEN
        IF v_existing_op.operation_type = 'RESERVATION'
           AND v_existing_op.job_id = p_job_id
           AND v_existing_op.reservation_id IS NOT NULL THEN

            SELECT
                j.published_at,
                j.expires_at,
                j.status
            INTO
                v_published_at,
                v_expires_at,
                v_job_status
            FROM public.jobs j
            WHERE j.id = p_job_id;

            SELECT
                cr.amount,
                cr.gross_amount,
                cr.promotion_coverage_amount,
                cr.promotion_credit_id,
                cr.status
            INTO
                v_net_reservation_amount,
                v_gross_fee,
                v_promotion_coverage_amount,
                v_promotion_credit_id,
                v_replay_reservation_status
            FROM public.customer_reservations cr
            WHERE cr.id = v_existing_op.reservation_id;

            IF v_net_reservation_amount IS NULL THEN
                RAISE EXCEPTION
                    'IDEMPOTENCY_STATE_ERROR: Existing reservation % cannot be loaded',
                    v_existing_op.reservation_id;
            END IF;

            -- Reconstruct the ORIGINAL response snapshot from the durable
            -- success audit row. Idempotent replay must return the same
            -- business result the first successful call committed; it must
            -- not drift because other wallet activity happened later.
            SELECT
                al.action,
                al.payload
            INTO
                v_replay_action,
                v_replay_payload
            FROM public.audit_logs al
            WHERE al.entity_type = 'job'
              AND al.entity_id = p_job_id
              AND al.payload->>'idempotency_key' = p_idempotency_key
              AND al.action IN (
                  'PUBLISH_JOB_RESERVED',
                  'JOB_EXPIRED_NO_ELIGIBLE_CRAFTSMAN'
              )
            ORDER BY al.created_at DESC, al.id DESC
            LIMIT 1;

            IF v_replay_action IS NULL
               OR v_replay_payload IS NULL
               OR v_replay_payload->>'available_balance_after' IS NULL THEN
                RAISE EXCEPTION
                    'IDEMPOTENCY_STATE_ERROR: Publish replay audit snapshot is missing or incomplete for job %',
                    p_job_id;
            END IF;

            v_replay_available_balance :=
                (v_replay_payload->>'available_balance_after')::NUMERIC(12,2);

            v_replay_no_eligible :=
                v_replay_action = 'JOB_EXPIRED_NO_ELIGIBLE_CRAFTSMAN';

            IF v_replay_no_eligible THEN
                -- This audit snapshot must describe a completed immediate-
                -- release outcome.
                IF v_replay_reservation_status IS DISTINCT FROM 'RELEASED'
                   OR v_job_status IS DISTINCT FROM 'EXPIRED'
                   OR (v_replay_payload->>'no_eligible_craftsman')::BOOLEAN IS DISTINCT FROM TRUE
                THEN
                    RAISE EXCEPTION
                        'IDEMPOTENCY_STATE_ERROR: No-eligible publish replay state is incomplete for job %',
                        p_job_id;
                END IF;

                RETURN jsonb_build_object(
                    'result', 'ok',
                    'job_id', p_job_id,
                    'status', v_job_status,
                    'reservation_id', v_existing_op.reservation_id,
                    'reserved_amount', v_net_reservation_amount,
                    'gross_customer_fee', v_gross_fee,
                    'promotion_coverage_amount', v_promotion_coverage_amount,
                    'promotion_credit_id', v_promotion_credit_id,
                    'published_at', v_published_at,
                    'expires_at', v_expires_at,
                    'released_amount', v_net_reservation_amount,
                    'no_eligible_craftsman', TRUE,
                    'available_balance_after', v_replay_available_balance,
                    'idempotent_replay', true
                );
            END IF;

            -- Normal replay must correspond to the normal publish audit and
            -- retain the OPEN/ACTIVE state boundary.
            IF v_replay_action <> 'PUBLISH_JOB_RESERVED'
               OR v_replay_reservation_status IS DISTINCT FROM 'ACTIVE'
               OR v_job_status IS DISTINCT FROM 'OPEN' THEN
                RAISE EXCEPTION
                    'IDEMPOTENCY_STATE_ERROR: Normal publish replay state is incomplete for job %',
                    p_job_id;
            END IF;

            RETURN jsonb_build_object(
                'result', 'ok',
                'job_id', p_job_id,
                'status', v_job_status,
                'reservation_id', v_existing_op.reservation_id,
                'reserved_amount', v_net_reservation_amount,
                'gross_customer_fee', v_gross_fee,
                'promotion_coverage_amount', v_promotion_coverage_amount,
                'promotion_credit_id', v_promotion_credit_id,
                'published_at', v_published_at,
                'expires_at', v_expires_at,
                'available_balance_after', v_replay_available_balance,
                'idempotent_replay', true
            );
        ELSE
            RAISE EXCEPTION
                'IDEMPOTENCY_KEY_COLLISION: Key already used for a different operation or job';
        END IF;
    END IF;

    -- ========================================================================
    -- E. CRAFT ACTIVE GATE + STATE GATE
    -- ========================================================================
    SELECT sc.is_active
    INTO v_craft_active
    FROM public.service_categories sc
    WHERE sc.id = v_job_craft_id;

    IF v_craft_active IS DISTINCT FROM true THEN
        RAISE EXCEPTION
            'INACTIVE_CRAFT: The craft category for this job is not active for publishing';
    END IF;

    IF v_job_status <> 'DRAFT' THEN
        RAISE EXCEPTION
            'INVALID_JOB_STATE: Only DRAFT jobs can be published (current: %)',
            v_job_status;
    END IF;

    -- ========================================================================
    -- F. READ + VALIDATE CONFIGURATION (MVCC — SETTINGS ARE NEVER LOCKED)
    -- ========================================================================
    -- [FIX-16] This section validates, BEFORE ANY WRITE, the complete set of
    -- settings the post-write strict eligibility gate at section M reads:
    --   match_fee_customer_egp      (baseline: shape + range + 2dp)
    --   job_open_window_minutes      (baseline: shape + range)
    --   match_radius_meters          (baseline shape + [FIX-16] range)
    --   match_fee_craftsman_egp      ([FIX-16]: shape + range + 2dp)
    -- The pre-write validation makes malformed settings fail before any
    -- reservation/job-operation write in the normal no-drift case. Under
    -- READ COMMITTED, section M may still observe a later committed settings
    -- change because it is a separate statement; M therefore remains a strict
    -- defensive re-check. If it raises CONFIG_ERROR, the outer PL/pgSQL
    -- EXCEPTION handler rolls back the earlier writes made by this function
    -- before persisting the failure audit and returning the whitelisted error.
    -- ========================================================================
    SELECT ps.value
    INTO v_fee_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'match_fee_customer_egp';

    SELECT ps.value
    INTO v_window_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'job_open_window_minutes';

    SELECT ps.value
    INTO v_radius_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'match_radius_meters';

    SELECT ps.value
    INTO v_craftsman_fee_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'match_fee_craftsman_egp';

    IF v_fee_setting IS NULL
       OR (v_fee_setting #>> '{}') !~ '^[0-9]+(\.[0-9]+)?$' THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: platform setting match_fee_customer_egp is missing or invalid';
    END IF;

    IF v_window_setting IS NULL
       OR (v_window_setting #>> '{}') !~ '^[0-9]+$' THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: platform setting job_open_window_minutes is missing or invalid';
    END IF;

    IF v_radius_setting IS NULL
       OR (v_radius_setting #>> '{}') !~ '^[0-9]+(\.[0-9]+)?$' THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: platform setting match_radius_meters is missing or invalid';
    END IF;

    IF v_craftsman_fee_setting IS NULL
       OR (v_craftsman_fee_setting #>> '{}') !~ '^[0-9]+(\.[0-9]+)?$' THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: platform setting match_fee_craftsman_egp is missing or invalid';
    END IF;

    v_customer_fee_raw := (v_fee_setting #>> '{}')::NUMERIC;
    v_open_window_numeric := (v_window_setting #>> '{}')::NUMERIC;
    v_craftsman_fee_raw := (v_craftsman_fee_setting #>> '{}')::NUMERIC;

    IF v_customer_fee_raw < 0
       OR v_customer_fee_raw > 9999999999.99
       OR round(v_customer_fee_raw, 2) <> v_customer_fee_raw THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: match_fee_customer_egp must be a non-negative NUMERIC(12,2) value';
    END IF;

    IF v_open_window_numeric < 1
       OR v_open_window_numeric > 2147483647
       OR v_open_window_numeric <> trunc(v_open_window_numeric) THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: job_open_window_minutes must be a positive INT';
    END IF;

    -- Mirrors the canonical projection's range check exactly.
    IF v_craftsman_fee_raw < 0
       OR v_craftsman_fee_raw > 9999999999.99
       OR round(v_craftsman_fee_raw, 2) <> v_craftsman_fee_raw THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: match_fee_craftsman_egp must be a non-negative NUMERIC(12,2) value';
    END IF;

    -- Mirrors the canonical projection's range check exactly.
    IF (v_radius_setting #>> '{}')::NUMERIC < 0
       OR (v_radius_setting #>> '{}')::NUMERIC > 100000000 THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: match_radius_meters is out of supported range';
    END IF;

    v_customer_fee := v_customer_fee_raw::NUMERIC(12, 2);
    v_open_window_minutes := v_open_window_numeric::INT;

    v_published_at := now();
    v_expires_at := v_published_at
        + make_interval(mins => v_open_window_minutes);

    -- ========================================================================
    -- G. LOCK CUSTOMER WALLET + RE-DERIVE BALANCES  (LOCK STAGE 2)
    -- ========================================================================
    SELECT w.id
    INTO v_wallet_id
    FROM public.wallets w
    WHERE w.user_id = v_customer_id
    FOR UPDATE;

    IF v_wallet_id IS NULL THEN
        RAISE EXCEPTION
            'WALLET_NOT_FOUND: Operational wallet for user % does not exist',
            v_customer_id;
    END IF;

    -- PERFORMANCE WATCHPOINT (W1/W2) — NOT A CURRENT DEFECT:
    --   The two SUMs below scan the customer's full ledger history and
    --   ACTIVE reservations on every publish. Deliberately kept: the LEDGER
    --   IS THE SOURCE OF TRUTH. Remediation only with post-launch EXPLAIN
    --   ANALYZE evidence. Do not pre-optimize.
    SELECT COALESCE(SUM(wl.amount), 0.00)
    INTO v_book_balance
    FROM public.wallet_ledgers wl
    WHERE wl.wallet_id = v_wallet_id;

    SELECT COALESCE(SUM(cr.amount), 0.00)
    INTO v_reserved_balance
    FROM public.customer_reservations cr
    WHERE cr.wallet_id = v_wallet_id
      AND cr.status = 'ACTIVE';

    v_available_balance := v_book_balance - v_reserved_balance;

    -- ========================================================================
    -- H. SELECT ONE ELIGIBLE PROMOTION CREDIT (LOCK STAGE 5: CREDIT + its
    --    child PROMOTION row; stage 4 RESERVATION is satisfied by the
    --    INSERT in section J, under the wallet lock)
    -- ========================================================================
    SELECT
        pc.id,
        pc.amount
    INTO
        v_promotion_credit_id,
        v_promotion_credit_amount
    FROM public.promotion_credits pc
    JOIN public.promotions p
      ON p.id = pc.promotion_id
    WHERE pc.user_id = v_customer_id
      AND pc.status = 'ACTIVE'
      AND (pc.expires_at IS NULL OR pc.expires_at >= v_expires_at)
      AND p.status = 'ACTIVE'
      AND p.starts_at <= v_published_at
      AND (p.ends_at IS NULL OR p.ends_at >= v_expires_at)
      AND p.applies_to IN ('CUSTOMER', 'BOTH')
      AND NOT EXISTS (
          SELECT 1
          FROM public.customer_reservations cr
          WHERE cr.promotion_credit_id = pc.id
            AND cr.status = 'ACTIVE'
      )
    ORDER BY
        CASE WHEN pc.amount >= v_customer_fee THEN 0 ELSE 1 END,
        ABS(pc.amount - v_customer_fee),
        pc.created_at,
        pc.id
    LIMIT 1
    FOR UPDATE OF pc, p;

    IF v_promotion_credit_id IS NOT NULL THEN
        v_promotion_coverage_amount := LEAST(
            v_customer_fee,
            v_promotion_credit_amount
        );
    END IF;

    v_net_reservation_amount :=
        v_customer_fee - v_promotion_coverage_amount;

    IF v_net_reservation_amount < 0 THEN
        RAISE EXCEPTION
            'INTERNAL_FINANCIAL_ERROR: Net reservation amount became negative';
    END IF;

    -- ========================================================================
    -- I. VERIFY AVAILABLE BALANCE AGAINST NET RESERVATION
    -- ========================================================================
    IF v_available_balance < v_net_reservation_amount THEN
        RAISE EXCEPTION
            'INSUFFICIENT_AVAILABLE_BALANCE: Available balance (% EGP) is less than required fee after promotion coverage (% EGP)',
            v_available_balance,
            v_net_reservation_amount;
    END IF;

    -- ========================================================================
    -- J. CREATE ACTIVE RESERVATION
    -- ========================================================================
    INSERT INTO public.customer_reservations (
        customer_id,
        wallet_id,
        amount,
        gross_amount,
        promotion_coverage_amount,
        promotion_credit_id,
        status
    ) VALUES (
        v_customer_id,
        v_wallet_id,
        v_net_reservation_amount,
        v_customer_fee,
        v_promotion_coverage_amount,
        v_promotion_credit_id,
        'ACTIVE'
    )
    RETURNING id INTO v_reservation_id;

    -- ========================================================================
    -- K. BIND JOB <-> RESERVATION AND OPEN THE JOB
    -- ========================================================================
    UPDATE public.jobs
    SET
        status = 'OPEN',
        reservation_id = v_reservation_id,
        published_at = v_published_at,
        expires_at = v_expires_at
    WHERE id = p_job_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'JOB_UPDATE_FAILED: Job % could not be opened', p_job_id;
    END IF;

    -- ========================================================================
    -- L. CREATE IDEMPOTENT RESERVATION OPERATION
    -- ========================================================================
    INSERT INTO public.financial_operations (
        idempotency_key,
        operation_type,
        job_id,
        reservation_id
    ) VALUES (
        p_idempotency_key,
        'RESERVATION',
        p_job_id,
        v_reservation_id
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO v_operation_id;

    -- DEFENSIVE ASSERTION (C4-rev1): same-key/same-job execution is fully
    -- serialized by the JOB FOR UPDATE + the replay check; this branch must
    -- remain unreachable. NOT in the business whitelist -> re-raises as a
    -- real database error (5xx), no audit row, by design.
    IF v_operation_id IS NULL THEN
        SELECT
            fo.id,
            fo.operation_type,
            fo.job_id,
            fo.reservation_id
        INTO v_existing_op
        FROM public.financial_operations fo
        WHERE fo.idempotency_key = p_idempotency_key
        LIMIT 1;

        IF v_existing_op.id IS NOT NULL
           AND v_existing_op.operation_type = 'RESERVATION'
           AND v_existing_op.job_id = p_job_id THEN
            RAISE EXCEPTION
                'IDEMPOTENCY_RACE: Invariant violation - reservation operation appeared after the initial replay check despite the job lock; investigate the serialization contract';
        END IF;

        RAISE EXCEPTION
            'IDEMPOTENCY_KEY_COLLISION: Key already used for a different operation or job';
    END IF;

    -- ========================================================================
    -- M. PART 3B — IMMEDIATE EXPIRY WHEN NO FINANCIALLY ELIGIBLE CRAFTSMAN
    -- ========================================================================
    -- ELIGIBILITY_BOUNDARY_MARKER: CANONICAL_FINANCIAL_BROADCAST
    --
    -- Canonical eligibility boundary:
    -- APPROVED + AVAILABLE + matching primary craft + matching work area
    -- + base location + configured radius
    -- + operational wallet available balance sufficient for the remaining
    --   Craftsman Match Fee after valid Promotion/Credit coverage.
    --
    -- This is a non-locking eligibility projection. It does not reserve,
    -- consume, or charge craftsman money. Final Accept remains authoritative
    -- and revalidates under its own lock chain.
    --
    -- [FIX-16]/[FIX-17] Every setting this strict gate reads was validated
    -- in section F BEFORE the writes for normal failure locality. Under READ
    -- COMMITTED the settings may still change between statements, so this gate
    -- remains a defensive re-check. If it raises CONFIG_ERROR, the outer
    -- PL/pgSQL EXCEPTION handler rolls back the earlier writes made by this
    -- function before returning the whitelisted error.
    SELECT private.published_job_has_eligible_craftsperson(
        p_job_id
    )
    INTO v_has_eligible_craftsman;

    IF NOT v_has_eligible_craftsman THEN
        ----------------------------------------------------------------
        -- Immediate release: reservation ACTIVE -> RELEASED
        ----------------------------------------------------------------
        UPDATE public.customer_reservations
        SET status = 'RELEASED'
        WHERE id = v_reservation_id
          AND status = 'ACTIVE';

        IF NOT FOUND THEN
            RAISE EXCEPTION
                'INTERNAL_PUBLISH_STATE_ERROR: Reservation % could not be released for no-eligible outcome',
                v_reservation_id;
        END IF;

        ----------------------------------------------------------------
        -- Job OPEN -> EXPIRED
        ----------------------------------------------------------------
        UPDATE public.jobs
        SET status = 'EXPIRED'
        WHERE id = p_job_id
          AND status = 'OPEN';

        IF NOT FOUND THEN
            RAISE EXCEPTION
                'INTERNAL_PUBLISH_STATE_ERROR: Job % could not transition to EXPIRED for no-eligible outcome',
                p_job_id;
        END IF;

        ----------------------------------------------------------------
        -- One idempotent RELEASE operation, SAME key as the sweeper
        ----------------------------------------------------------------
        INSERT INTO public.financial_operations (
            idempotency_key,
            operation_type,
            job_id,
            reservation_id
        ) VALUES (
            'AUTO_RELEASE_JOB_' || p_job_id::TEXT,
            'RELEASE',
            p_job_id,
            v_reservation_id
        )
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING id INTO v_release_operation_id;

        IF v_release_operation_id IS NULL THEN
            SELECT
                fo.operation_type,
                fo.job_id,
                fo.reservation_id
            INTO
                v_existing_op.operation_type,
                v_existing_op.job_id,
                v_existing_op.reservation_id
            FROM public.financial_operations fo
            WHERE fo.idempotency_key = 'AUTO_RELEASE_JOB_' || p_job_id::TEXT;

            IF v_existing_op.operation_type IS DISTINCT FROM 'RELEASE'
               OR v_existing_op.job_id IS DISTINCT FROM p_job_id
               OR v_existing_op.reservation_id IS DISTINCT FROM v_reservation_id THEN
                RAISE EXCEPTION
                    'INTERNAL_PUBLISH_STATE_ERROR: AUTO_RELEASE key for job % is held by a foreign/mismatched operation — investigate data corruption',
                    p_job_id;
            END IF;

            RAISE EXCEPTION
                'IDEMPOTENCY_RACE: Immediate release operation already exists despite the job lock; investigate the serialization contract';
        END IF;

        ----------------------------------------------------------------
        -- Durable replay marker + evidence
        ----------------------------------------------------------------
        INSERT INTO public.audit_logs (
            actor_id,
            action,
            entity_type,
            entity_id,
            payload
        ) VALUES (
            v_customer_id,
            'JOB_EXPIRED_NO_ELIGIBLE_CRAFTSMAN',
            'job',
            p_job_id,
            jsonb_build_object(
                'reservation_id', v_reservation_id,
                'reservation_operation_id', v_operation_id,
                'release_operation_id', v_release_operation_id,
                'gross_customer_fee', v_customer_fee,
                'promotion_coverage_amount', v_promotion_coverage_amount,
                'promotion_credit_id', v_promotion_credit_id,
                'reserved_amount', v_net_reservation_amount,
                'released_amount', v_net_reservation_amount,
                'available_balance_after', v_available_balance,
                'no_eligible_craftsman', TRUE,
                'published_at', v_published_at,
                'expires_at', v_expires_at,
                'idempotency_key', p_idempotency_key,
                'eligibility_boundary', 'CANONICAL_FINANCIAL_BROADCAST'
            )
        );

        RETURN jsonb_build_object(
            'result', 'ok',
            'job_id', p_job_id,
            'status', 'EXPIRED',
            'reservation_id', v_reservation_id,
            'reserved_amount', v_net_reservation_amount,
            'gross_customer_fee', v_customer_fee,
            'promotion_coverage_amount', v_promotion_coverage_amount,
            'promotion_credit_id', v_promotion_credit_id,
            'published_at', v_published_at,
            'expires_at', v_expires_at,
            'released_amount', v_net_reservation_amount,
            'no_eligible_craftsman', TRUE,
            'available_balance_after', v_available_balance,
            'idempotent_replay', false
        );
    END IF;

    -- ========================================================================
    -- N. AUDIT (SUCCESS — normal OPEN path)
    -- ========================================================================
    INSERT INTO public.audit_logs (
        actor_id,
        action,
        entity_type,
        entity_id,
        payload
    ) VALUES (
        v_customer_id,
        'PUBLISH_JOB_RESERVED',
        'job',
        p_job_id,
        jsonb_build_object(
            'reservation_id', v_reservation_id,
            'operation_id', v_operation_id,
            'gross_customer_fee', v_customer_fee,
            'promotion_coverage_amount', v_promotion_coverage_amount,
            'promotion_credit_id', v_promotion_credit_id,
            'reserved_amount', v_net_reservation_amount,
            'available_balance_after',
                (v_available_balance - v_net_reservation_amount),
            'published_at', v_published_at,
            'expires_at', v_expires_at,
            'idempotency_key', p_idempotency_key,
            'eligibility_boundary', 'CANONICAL_FINANCIAL_BROADCAST'
        )
    );

    -- ========================================================================
    -- O. SUCCESS RESPONSE (normal OPEN path)
    -- ========================================================================
    RETURN jsonb_build_object(
        'result', 'ok',
        'job_id', p_job_id,
        'status', 'OPEN',
        'reservation_id', v_reservation_id,
        'reserved_amount', v_net_reservation_amount,
        'gross_customer_fee', v_customer_fee,
        'promotion_coverage_amount', v_promotion_coverage_amount,
        'promotion_credit_id', v_promotion_credit_id,
        'published_at', v_published_at,
        'expires_at', v_expires_at,
        'available_balance_after',
            (v_available_balance - v_net_reservation_amount),
        'idempotent_replay', false
    );

-- ============================================================================
-- P. FAILURE HANDLER (Spec L: failed reservation attempts are audited)
-- ============================================================================
-- WHITELIST CONTRACT: the 12 business codes return result='error' + one
-- PUBLISH_JOB_ATTEMPT_FAILED audit row; the idempotency key is NOT consumed.
-- Known malformed-setting validation runs BEFORE any write ([FIX-16]),
-- improving failure locality. If the defensive section-M re-check later raises
-- CONFIG_ERROR because settings changed between statements, the outer PL/pgSQL
-- EXCEPTION handler rolls back this function's earlier writes before the audit
-- insert. Bug-class codes (INTERNAL_FINANCIAL_ERROR,
-- INTERNAL_PUBLISH_STATE_ERROR, IDEMPOTENCY_STATE_ERROR, JOB_UPDATE_FAILED)
-- and the invariant violation IDEMPOTENCY_RACE re-raise as real database
-- errors (5xx, full rollback) by whitelist ABSENCE. Adding a business code
-- means adding it at the RAISE site AND here.
-- ============================================================================
EXCEPTION
    WHEN OTHERS THEN
        v_error_code := NULL;

        IF SQLERRM ~ '^[A-Z][A-Z0-9_]+:' THEN
            v_error_code := split_part(SQLERRM, ':', 1);
        END IF;

        IF v_error_code IS NULL
           OR v_error_code NOT IN (
                'AUTH_REQUIRED',
                'INVALID_JOB_ID',
                'INVALID_IDEMPOTENCY_KEY',
                'FORBIDDEN_ROLE',
                'JOB_NOT_FOUND',
                'ACCESS_DENIED',
                'IDEMPOTENCY_KEY_COLLISION',
                'INACTIVE_CRAFT',
                'INVALID_JOB_STATE',
                'CONFIG_ERROR',
                'WALLET_NOT_FOUND',
                'INSUFFICIENT_AVAILABLE_BALANCE'
           )
        THEN
            RAISE;
        END IF;

        INSERT INTO public.audit_logs (
            actor_id,
            action,
            entity_type,
            entity_id,
            reason,
            payload
        ) VALUES (
            v_customer_id,
            'PUBLISH_JOB_ATTEMPT_FAILED',
            'job',
            p_job_id,
            v_error_code,
            jsonb_build_object(
                'error_code', v_error_code,
                'message', SQLERRM,
                'idempotency_key', p_idempotency_key
            )
        );

        RETURN jsonb_build_object(
            'result', 'error',
            'error_code', v_error_code,
            'message', SQLERRM,
            'idempotent_replay', false
        );
END;
$function$;
-- ============================================================================
-- 2.1. SELF-VERIFICATION OF THE PUBLISH RPC (prosrc, never deparse matching)
-- Whitespace-independent: every check matches a stable semantic token that
-- genuinely appears in the function BODY (prosrc), never a signature token
-- and never a rendered-text comparison of a catalog column.
-- No search_path assertion here on purpose: SET search_path = '' is declared
-- in the DDL directly above and is verified by eye in post-exec #4.
-- ============================================================================
DO $verify_publish$
DECLARE
    v_src    text;
    v_secdef boolean;
BEGIN
    SELECT p.prosrc, p.prosecdef
    INTO v_src, v_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.publish_job_with_reservation(uuid,text)'::regprocedure;

    IF v_src IS NULL THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: publish_job_with_reservation is missing';
    END IF;

    IF v_secdef IS NOT TRUE THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: publish RPC is not SECURITY DEFINER';
    END IF;

    IF position('JOB_EXPIRED_NO_ELIGIBLE_CRAFTSMAN' IN v_src) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: no-eligible audit/replay marker missing';
    END IF;

    IF position('AUTO_RELEASE_JOB_' IN v_src) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: immediate-release idempotency key missing';
    END IF;

    -- The publish RPC must reach the canonical projection THROUGH THE NAMED
    -- WRAPPER, not by inlining it. Requiring the projection name here would
    -- be a false negative.
    IF position('ELIGIBILITY_BOUNDARY_MARKER' IN v_src) = 0
       OR position('private.published_job_has_eligible_craftsperson' IN v_src) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: publish-time canonical financial eligibility gate missing';
    END IF;

    IF position('public.ST_DWithin' IN v_src) > 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: publish RPC still contains a direct ST_DWithin eligibility query';
    END IF;

    IF position('released_amount' IN v_src) = 0
       OR position('no_eligible_craftsman' IN v_src) = 0
       OR position('available_balance_after' IN v_src) = 0
       OR position('v_replay_action' IN v_src) = 0
       OR position('payload->>''idempotency_key''' IN v_src) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: Part 3B response/replay contract missing';
    END IF;

    -- The normal-path response uses the OPEN literal; the no-eligible path
    -- intentionally uses v_job_status, so 'EXPIRED' is not a literal here.
    IF position('''status'', ''OPEN''' IN v_src) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: normal publish OPEN response status member is missing';
    END IF;

    -- The verified baseline regions must still be intact.
    IF position('A. BASIC INPUT / AUTH' IN v_src) = 0
       OR position('C. LOCK + VERIFY JOB FIRST' IN v_src) = 0
       OR position('K. BIND JOB <-> RESERVATION AND OPEN THE JOB' IN v_src) = 0
       OR position('O. SUCCESS RESPONSE' IN v_src) = 0
       OR position('P. FAILURE HANDLER' IN v_src) = 0
       OR position('WHITELIST CONTRACT' IN v_src) = 0
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: a verified publish RPC region is missing';
    END IF;

    -- [FIX-16]/[FIX-17] The pre-write validation of the craftsman fee
    -- setting must exist so malformed configuration fails before any write in
    -- the normal path. Section M remains a defensive strict re-check under
    -- READ COMMITTED; if it raises later, the outer EXCEPTION handler must
    -- roll back earlier writes.
    IF position('match_fee_craftsman_egp' IN v_src) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: pre-write craftsman-fee validation missing';
    END IF;

    -- The publish-time wrapper must be job-scoped and must NOT inline the
    -- scope flag itself.
    SELECT p.prosrc INTO v_src
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.published_job_has_eligible_craftsperson(uuid)'::regprocedure;

    IF v_src IS NULL
       OR position('ARRAY[p_job_id]' IN v_src) = 0
       OR position('p_scope_all_craftsmen' IN v_src) > 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: publish eligibility wrapper is malformed';
    END IF;

    RAISE NOTICE 'PUBLISH RPC SELF-CHECK PASSED (v3.14, prosrc-based)';
END;
$verify_publish$;
-- ============================================================================
-- 3. SAFE AUTHENTICATED JOB-CARD DISCOVERY WRAPPER
-- The canonical projection stays server-only because it returns financial
-- fields. This wrapper binds auth.uid() internally, so a caller cannot ask
-- for another craftsman's feed, and exposes Job Card fields only.
-- ============================================================================
CREATE OR REPLACE FUNCTION private.get_broadcast_job_cards()
RETURNS TABLE (
    job_id uuid,
    craft_id uuid,
    region_id uuid,
    description text,
    budget_text text,
    published_at timestamptz,
    expires_at timestamptz,
    distance_bucket_meters integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
    SELECT
        e.job_id,
        j.craft_id,
        j.region_id,
        j.description,
        j.budget_text,
        j.published_at,
        j.expires_at,
        (
            pg_catalog.floor(e.distance_meters / 500.0::double precision)
            * 500::double precision
        )::integer
    FROM private.get_broadcast_eligible_craftsmen(
        NULL,            -- the entire OPEN set, resolved in ONE pass
        auth.uid(),      -- NULL-safe: no rows for an unresolvable identity
        FALSE,           -- scope_all
        FALSE            -- fail-soft
    ) e
    JOIN public.jobs j
      ON j.id = e.job_id
    WHERE j.status = 'OPEN'
      AND j.expires_at > pg_catalog.now();
$function$;
ALTER FUNCTION private.get_broadcast_job_cards()
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.get_broadcast_job_cards()
FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION private.get_broadcast_job_cards()
TO authenticated, service_role;
COMMENT ON FUNCTION private.get_broadcast_job_cards()
IS 'Safe Job Card discovery wrapper. Canonical financial eligibility remains server-only; callers are bound to auth.uid(). Exposes Job Card fields only, never financial eligibility fields. service_role retains EXECUTE because it retains SELECT on public.broadcast_jobs, but without a JWT subject the function returns zero rows.';
-- ============================================================================
-- 4. RLS-SAFE DISCOVERY PREDICATE
-- Fails CLOSED on a NULL identity (a NULL craftsman scope would otherwise
-- widen the projection to every craftsman) and fails SOFT on configuration
-- drift, because this function is evaluated from RLS policies: raising here
-- would turn an RLS decision into a 500.
--
-- KNOWN P1 (open, needs a product decision): this predicate still performs
-- the money aggregation work, and its only consumer today is the
-- job_photos_select RLS policy, which evaluates it PER ROW. Candidate
-- photo rows therefore each pay for a book/reserved/credit aggregation.
-- The discovery feed is the real gate, and job_id is an unguessable UUID, so
-- making this predicate money-free is the expected fix, but whether a
-- craftsman who cannot pay should see a photo is a product call, not an
-- implementation detail.
-- ============================================================================
CREATE OR REPLACE FUNCTION private.auth_can_discover_job(p_job_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
    IF auth.uid() IS NULL OR p_job_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM private.get_broadcast_eligible_craftsmen(
            ARRAY[p_job_id],
            auth.uid(),
            FALSE,
            FALSE
        ) e
        WHERE e.job_id = p_job_id
          AND e.craftsman_id = auth.uid()
    );
END;
$function$;
ALTER FUNCTION private.auth_can_discover_job(uuid)
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.auth_can_discover_job(uuid)
FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION private.auth_can_discover_job(uuid) TO authenticated;
COMMENT ON FUNCTION private.auth_can_discover_job(uuid)
IS 'RLS-safe discovery predicate (only consumer today: job_photos_select, evaluated per row). Fails closed on NULL identity/job; fails soft on configuration drift so a policy evaluation can never surface as a 500. KNOWN P1: still performs the money aggregations; making it money-free is a pending product decision.';
-- ============================================================================
-- 5. PUBLIC DISCOVERY VIEW (no N+1)
-- security_invoker=false and security_barrier=true MUST be stated:
-- CREATE OR REPLACE VIEW takes the NEW definition's options, so omitting
-- either one silently changes the security posture.
-- ============================================================================
CREATE OR REPLACE VIEW public.broadcast_jobs
WITH (security_invoker = false, security_barrier = true)
AS
SELECT
    c.job_id AS id,
    c.craft_id,
    c.region_id,
    c.description,
    c.budget_text,
    c.published_at,
    c.expires_at,
    c.distance_bucket_meters
FROM private.get_broadcast_job_cards() c;
COMMENT ON VIEW public.broadcast_jobs
IS 'Authenticated live Job Card discovery feed. Eligibility is evaluated in a single set-based projection. security_invoker=false and security_barrier=true are intentional and asserted at the end of this migration.';
-- ============================================================================
-- 6. BATCH-SAFE JOB_AVAILABLE NOTIFICATION PRIMITIVE (uuid[] overload)
--
-- DEDUPE SEMANTICS DIFFER FROM THE SCALAR OVERLOAD, BY DESIGN:
--   batch  (this one) : DO NOTHING  -> returns NEWLY-CREATED rows only
--   scalar (existing) : DO UPDATE  -> returns the existing row id
-- Both preserve the (user_id, dedupe_key) partial unique index. Broadcast
-- fanout is an at-most-once enqueue request, so DO NOTHING is correct here.
-- ============================================================================
CREATE OR REPLACE FUNCTION private.enqueue_notification(
    p_user_ids uuid[],
    p_notification_type text,
    p_title text,
    p_body text,
    p_deep_link text,
    p_dedupe_key text,
    p_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_created integer := 0;
BEGIN
    IF p_user_ids IS NULL OR pg_catalog.cardinality(p_user_ids) = 0 THEN
        RETURN 0;
    END IF;

    IF p_dedupe_key IS NULL THEN
        WITH candidate_users AS (
            SELECT DISTINCT u.user_id
            FROM pg_catalog.unnest(p_user_ids) AS u(user_id)
            WHERE u.user_id IS NOT NULL
        ),
        inserted AS (
            INSERT INTO public.notifications (
                user_id, notification_type, title, body,
                deep_link, dedupe_key, payload
            )
            SELECT
                cu.user_id, p_notification_type, p_title, p_body,
                p_deep_link, NULL, COALESCE(p_payload, '{}'::jsonb)
            FROM candidate_users cu
            RETURNING id
        )
        SELECT count(*)::integer INTO v_created FROM inserted;
    ELSE
        WITH candidate_users AS (
            SELECT DISTINCT u.user_id
            FROM pg_catalog.unnest(p_user_ids) AS u(user_id)
            WHERE u.user_id IS NOT NULL
        ),
        inserted AS (
            INSERT INTO public.notifications (
                user_id, notification_type, title, body,
                deep_link, dedupe_key, payload
            )
            SELECT
                cu.user_id, p_notification_type, p_title, p_body,
                p_deep_link, p_dedupe_key, COALESCE(p_payload, '{}'::jsonb)
            FROM candidate_users cu
            ON CONFLICT (user_id, dedupe_key)
                WHERE dedupe_key IS NOT NULL
            DO NOTHING
            RETURNING id
        )
        SELECT count(*)::integer INTO v_created FROM inserted;
    END IF;

    RETURN v_created;
END;
$function$;
ALTER FUNCTION private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)
FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)
IS 'Batch overload of the canonical notification primitive. DEDUPE SEMANTICS DIFFER BY DESIGN from the scalar overload: batch = DO NOTHING (returns newly-created rows only), scalar = DO UPDATE. Both preserve the (user_id, dedupe_key) partial unique index. Server-only; callers must establish recipient eligibility first.';
-- ============================================================================
-- 7. DURABLE JOB BROADCAST EVENT
-- The synchronous fanout cap is ADMIN-CONFIGURABLE via
-- platform_settings.job_broadcast_notification_fanout_limit (seed 500,
-- server bounds 1..5000). The trigger resolves it ONCE inside its own
-- exception boundary and passes it explicitly, which is why the recipient
-- projection can honestly be STABLE: it performs no runtime-config read and
-- takes no row lock.
--
-- The cap applies ONLY to notification fanout inside the publish
-- transaction. Canonical financial eligibility and public.broadcast_jobs
-- remain unbounded and authoritative.
-- ============================================================================

-- Remove the obsolete one-argument recipient helper if present, so two
-- competing runtime-limit implementations cannot survive an upgrade.
-- private is not an application API; this overload is internal.
DROP FUNCTION IF EXISTS private.job_broadcast_recipients(uuid);
CREATE OR REPLACE FUNCTION private.job_broadcast_recipients(
    p_job_id uuid,
    p_limit integer
)
RETURNS TABLE (
    craftsman_id uuid,
    distance_meters double precision,
    rank_no bigint,
    eligible_total bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_limit integer;
BEGIN
    -- greatest/least are grammar constructs: never schema-qualify them.
    v_limit := greatest(
        1,
        least(COALESCE(p_limit, 500), 5000)
    );

    -- Window functions are evaluated before LIMIT, so eligible_total is the
    -- true pre-truncation total even though LIMIT caps the returned rows.
    RETURN QUERY
    SELECT
        e.craftsman_id,
        e.distance_meters,
        row_number() OVER (ORDER BY e.distance_meters, e.craftsman_id) AS rank_no,
        count(*) OVER () AS eligible_total
    FROM private.get_broadcast_eligible_craftsmen(
        ARRAY[p_job_id],
        NULL,
        TRUE,
        FALSE          -- fail-soft: a broadcast must never throw
    ) e
    ORDER BY e.distance_meters, e.craftsman_id
    LIMIT v_limit;
END;
$function$;
ALTER FUNCTION private.job_broadcast_recipients(uuid,integer)
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.job_broadcast_recipients(uuid,integer)
FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.job_broadcast_recipients(uuid,integer)
IS 'Bounded notification recipient projection. The resolved fanout limit is supplied by the server-only broadcast trigger (which owns the exception boundary for the runtime-config read) and is clamped here to 1..5000. This function never reads runtime configuration and takes no row lock, so STABLE is honest. Canonical financial eligibility remains unbounded; this only caps notification fanout for transaction-availability safety, with deterministic nearest-first ordering and a pre-truncation eligible_total.';
CREATE OR REPLACE FUNCTION private.notify_job_broadcast()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_eligible_total    bigint   := 0;
    v_recipients        uuid[]   := '{}'::uuid[];
    v_notifications_new  integer  := 0;
    v_truncated          boolean  := false;
    v_limit              integer;
    v_error              text     := NULL;
    v_failure_code       text     := NULL;
BEGIN
    IF NEW.action IS DISTINCT FROM 'PUBLISH_JOB_RESERVED'
       OR NEW.entity_type IS DISTINCT FROM 'job'
       OR NEW.entity_id IS NULL
    THEN
        RETURN NULL;
    END IF;

    -- BROADCAST_ISOLATION_BOUNDARY_V3_14
    -- Every broadcast concern, INCLUDING runtime configuration resolution,
    -- lives inside this one exception-isolated region. A malformed admin
    -- setting or a state fault must become an audited broadcast failure,
    -- never a rollback of the committing financial publish.
    BEGIN
        -- Resolve the live admin-controlled runtime cap once for this event.
        -- On success v_limit is in 1..5000. If this statement raises,
        -- v_limit stays NULL, which the failure audit records directly.
        v_limit := private.get_integer_platform_setting(
            'job_broadcast_notification_fanout_limit',
            1,
            5000
        );

        IF NOT EXISTS (
            SELECT 1
            FROM public.jobs j
            WHERE j.id = NEW.entity_id
              AND j.status = 'OPEN'
              AND j.expires_at IS NOT NULL
              AND j.expires_at > pg_catalog.now()
        ) THEN
            v_failure_code := 'BROADCAST_JOB_NOT_OPEN';
            RAISE EXCEPTION
                'BROADCAST_JOB_NOT_OPEN: PUBLISH_JOB_RESERVED recorded for job % which is not currently OPEN',
                NEW.entity_id;
        END IF;

        SELECT
            COALESCE(max(r.eligible_total), 0),
            COALESCE(
                pg_catalog.array_agg(r.craftsman_id ORDER BY r.rank_no),
                '{}'::uuid[]
            )
        INTO v_eligible_total, v_recipients
        FROM private.job_broadcast_recipients(NEW.entity_id, v_limit) r;

        v_notifications_new := private.enqueue_notification(
            v_recipients,
            'JOB_AVAILABLE',
            'طلب خدمة جديد',
            'يوجد طلب خدمة جديد مناسب لتخصصك وموقعك.',
            'job:' || NEW.entity_id::text,
            'JOB_AVAILABLE:' || NEW.entity_id::text,
            pg_catalog.jsonb_build_object('job_id', NEW.entity_id)
        );
    EXCEPTION WHEN OTHERS THEN
        v_error := SQLSTATE || ': ' || SQLERRM;
    END;

    IF v_error IS NULL THEN
        v_truncated := (
            v_eligible_total > pg_catalog.cardinality(
                COALESCE(v_recipients, '{}'::uuid[])
            )
        );
    ELSE
        v_failure_code := COALESCE(
            v_failure_code,
            'BROADCAST_NOTIFICATION_FANOUT_FAILED'
        );
    END IF;

    ---------------------------------------------------------------------
    -- Durable outcome record
    ---------------------------------------------------------------------
    IF v_error IS NULL THEN
        BEGIN
            INSERT INTO public.audit_logs (
                actor_id, action, entity_type, entity_id, reason, payload
            ) VALUES (
                NEW.actor_id,
                'JOB_BROADCAST_ENQUEUED',
                'job',
                NEW.entity_id,
                CASE WHEN v_truncated THEN 'BROADCAST_TRUNCATED' ELSE NULL END,
                pg_catalog.jsonb_build_object(
                    'eligible_total',        v_eligible_total,
                    'recipients_queued',     pg_catalog.cardinality(
                        COALESCE(v_recipients, '{}'::uuid[])
                    ),
                    'notifications_created', v_notifications_new,
                    'broadcast_limit',       v_limit,
                    'truncated',             v_truncated,
                    'source_audit_log_id',   NEW.id,
                    'eligibility_boundary',  'CANONICAL_FINANCIAL_BROADCAST',
                    'limit_setting_key',     'job_broadcast_notification_fanout_limit'
                )
            );
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING
                'JOB_BROADCAST_SUCCESS_AUDIT_FAILED job=% sqlstate=% message=%',
                NEW.entity_id, SQLSTATE, SQLERRM;
        END;

        -- Truncation is an AVAILABILITY event, not silent data loss: the
        -- discovery view remains the authoritative live feed, and the
        -- nearest-first ordering prevents systematic starvation.
        IF v_truncated THEN
            RAISE WARNING
                'JOB_BROADCAST_TRUNCATED job=% eligible=% queued=% limit=%',
                NEW.entity_id,
                v_eligible_total,
                pg_catalog.cardinality(COALESCE(v_recipients, '{}'::uuid[])),
                v_limit;
        END IF;
    ELSE
        BEGIN
            INSERT INTO public.audit_logs (
                actor_id, action, entity_type, entity_id, reason, payload
            ) VALUES (
                NEW.actor_id,
                'JOB_BROADCAST_FAILED',
                'job',
                NEW.entity_id,
                v_failure_code,
                pg_catalog.jsonb_build_object(
                    'source_audit_log_id',  NEW.id,
                    'eligibility_boundary', 'CANONICAL_FINANCIAL_BROADCAST',
                    'broadcast_limit',      v_limit,
                    'limit_setting_key',    'job_broadcast_notification_fanout_limit',
                    'failure_code',         v_failure_code,
                    'error',                v_error
                )
            );
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING
                'JOB_BROADCAST_FAILURE_AUDIT_FAILED job=% sqlstate=% message=%',
                NEW.entity_id, SQLSTATE, SQLERRM;
        END;

        RAISE WARNING
            'JOB_BROADCAST_FAILED job=% code=% error=%',
            NEW.entity_id, v_failure_code, v_error;
    END IF;

    RETURN NULL;
END;
$function$;
ALTER FUNCTION private.notify_job_broadcast()
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.notify_job_broadcast()
FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS notify_job_broadcast_after_publish_audit
ON public.audit_logs;
CREATE TRIGGER notify_job_broadcast_after_publish_audit
AFTER INSERT ON public.audit_logs
FOR EACH ROW
WHEN (
    NEW.action = 'PUBLISH_JOB_RESERVED'
    AND NEW.entity_type = 'job'
    AND NEW.entity_id IS NOT NULL
)
EXECUTE FUNCTION private.notify_job_broadcast();
COMMENT ON FUNCTION private.notify_job_broadcast()
IS 'Best-effort durable JOB_AVAILABLE fanout from PUBLISH_JOB_RESERVED. The runtime fanout limit is read ONCE from the admin-controlled job_broadcast_notification_fanout_limit (seed 500, bounds 1..5000) inside a single exception-isolated region. The limit is a transaction-availability safety cap only, NOT an eligibility cap: canonical financial eligibility and public.broadcast_jobs remain authoritative and unbounded. Nearest-first deterministic truncation is audited, never silent. No broadcast fault can abort or invalidate a committing financial publish.';
-- ============================================================================
-- 8. ENABLE JOB_AVAILABLE THROUGH THE EXISTING FCM PIPELINE
-- The allowlist and the CHECK constraint MUST change in the same
-- transaction, or seed_notification_push_deliveries() silently fails closed.
-- ============================================================================
CREATE OR REPLACE FUNCTION private.critical_push_notification_types()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $function$
    SELECT ARRAY[
        'MATCH_CREATED',
        'JOB_EXPIRED',
        'JOB_AVAILABLE',
        'KYC_SUBMITTED',
        'KYC_REJECTED',
        'KYC_APPROVED',
        'KYC_SUSPENDED',
        'CORRECTION_REQUIRED'
    ]::text[];
$function$;
ALTER FUNCTION private.critical_push_notification_types()
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.critical_push_notification_types()
FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.critical_push_notification_types()
IS 'Single source of the critical push-type allowlist. Extending it REQUIRES the matching notifications_type_known CHECK change in the same migration.';
ALTER TABLE public.notifications
DROP CONSTRAINT notifications_type_known;
ALTER TABLE public.notifications
ADD CONSTRAINT notifications_type_known
CHECK (
    notification_type = ANY (
        ARRAY[
            'MATCH_CREATED'::text,
            'JOB_EXPIRED'::text,
            'JOB_AVAILABLE'::text,
            'KYC_SUBMITTED'::text,
            'KYC_REJECTED'::text,
            'KYC_APPROVED'::text,
            'KYC_SUSPENDED'::text,
            'CORRECTION_REQUIRED'::text
        ]
    )
);
-- ============================================================================
-- 9. FINAL CONTRACT / SECURITY / MECHANISM VERIFICATION
-- Every assertion matches a stable token that genuinely appears in the
-- function BODY (prosrc), a catalog fact, or a privilege. Never source
-- indentation, never a signature token checked against the body, and never
-- a rendered-text comparison of a catalog column whose rendering is not a
-- stable contract.
-- ============================================================================
DO $verify$
DECLARE
    v_src              text;
    v_def              text;
    v_secdef           boolean;
    v_volatile         text;
    v_reloptions       text[];
    v_constraint_types text[];
    v_fanout_limit     integer;
BEGIN
    -- ---- 9.1 SOURCE_ERROR: no schema-qualified keyword construct -----
    -- greatest/least/position are SQL GRAMMAR CONSTRUCTS, not catalog
    -- functions. Qualifying them makes the DDL fail.
    --
    -- KNOWN LIMITATION: DO blocks are not rows in pg_proc, so this check
    -- cannot see a regression placed inside a DO block. The CI lint at the
    -- top of this file is the guard that covers the whole artifact.
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.oid IN (
            'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'::regprocedure,
            'private.published_job_has_eligible_craftsperson(uuid)'::regprocedure,
            'private.job_broadcast_recipients(uuid,integer)'::regprocedure,
            'private.notify_job_broadcast()'::regprocedure,
            'private.get_broadcast_job_cards()'::regprocedure,
            'private.auth_can_discover_job(uuid)'::regprocedure,
            'private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)'::regprocedure,
            'private.critical_push_notification_types()'::regprocedure,
            'public.publish_job_with_reservation(uuid,text)'::regprocedure
        )
          AND p.prosrc ~ 'pg_catalog\.(greatest|least|position)\('
    ) THEN
        RAISE EXCEPTION
            'SOURCE_ERROR: a SQL keyword construct is schema-qualified (greatest/least/position are grammar constructs, not catalog functions)';
    END IF;

    -- ---- 9.2 trigger exists -----------------------------------------
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = 'public.audit_logs'::regclass
          AND t.tgname = 'notify_job_broadcast_after_publish_audit'
          AND NOT t.tgisinternal
    ) THEN
        RAISE EXCEPTION 'TRIGGER_ERROR: JOB broadcast trigger was not created';
    END IF;

    -- ---- 9.3 internal primitives remain server-only ------------------
    IF has_function_privilege('authenticated', 'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)', 'EXECUTE')
       OR has_function_privilege('anon',         'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)', 'EXECUTE')
       OR has_function_privilege('service_role', 'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)', 'EXECUTE')
    THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: canonical eligibility projection must remain server-only';
    END IF;

    IF has_function_privilege('authenticated', 'private.published_job_has_eligible_craftsperson(uuid)', 'EXECUTE')
       OR has_function_privilege('anon',         'private.published_job_has_eligible_craftsperson(uuid)', 'EXECUTE')
       OR has_function_privilege('service_role', 'private.published_job_has_eligible_craftsperson(uuid)', 'EXECUTE')
    THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: publish-time eligibility wrapper must remain server-only';
    END IF;

    IF has_function_privilege('authenticated', 'private.job_broadcast_recipients(uuid,integer)', 'EXECUTE')
       OR has_function_privilege('anon',         'private.job_broadcast_recipients(uuid,integer)', 'EXECUTE')
       OR has_function_privilege('service_role', 'private.job_broadcast_recipients(uuid,integer)', 'EXECUTE')
    THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: bounded notification recipient wrapper must remain server-only';
    END IF;

    IF has_function_privilege('authenticated', 'private.notify_job_broadcast()', 'EXECUTE')
       OR has_function_privilege('anon',         'private.notify_job_broadcast()', 'EXECUTE')
       OR has_function_privilege('service_role', 'private.notify_job_broadcast()', 'EXECUTE')
    THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: broadcast trigger function must remain server-only';
    END IF;

    IF has_function_privilege('authenticated', 'private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)', 'EXECUTE')
       OR has_function_privilege('anon',         'private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)', 'EXECUTE')
       OR has_function_privilege('service_role', 'private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)', 'EXECUTE')
    THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: batch enqueue_notification UUID[] overload must remain server-only';
    END IF;

    IF has_function_privilege('authenticated', 'private.critical_push_notification_types()', 'EXECUTE')
       OR has_function_privilege('anon',         'private.critical_push_notification_types()', 'EXECUTE')
    THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: critical push helper must remain server-only';
    END IF;

    -- ---- 9.4 batch notification primitive contract -------------------
    SELECT pg_catalog.pg_get_functiondef(p.oid), p.prosecdef
    INTO v_def, v_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)'::regprocedure;

    IF v_def IS NULL OR v_secdef IS NOT TRUE
       OR position('INSERT INTO public.notifications' IN v_def) = 0
       OR position('ON CONFLICT (user_id, dedupe_key)' IN v_def) = 0
       OR position('RETURNING id' IN v_def) = 0
    THEN
        RAISE EXCEPTION 'BATCH_NOTIFICATION_ERROR: UUID[] enqueue primitive contract is incomplete';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
        WHERE i.indrelid = 'public.notifications'::regclass
          AND idx.relname = 'uq_notifications_user_dedupe_key'
          AND i.indisunique
          AND i.indisvalid
          AND i.indpred IS NOT NULL
          AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '%(user_id, dedupe_key)%'
    ) THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: notifications dedupe unique index is missing/invalid';
    END IF;

    -- ---- 9.5 discovery surface --------------------------------------
    IF NOT has_function_privilege('authenticated', 'private.auth_can_discover_job(uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: authenticated must retain EXECUTE on auth_can_discover_job(uuid)';
    END IF;

    IF has_function_privilege('anon', 'private.auth_can_discover_job(uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: anon must not execute auth_can_discover_job(uuid)';
    END IF;

    IF NOT has_function_privilege('authenticated', 'private.get_broadcast_job_cards()', 'EXECUTE') THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: authenticated must retain EXECUTE on safe Job Card discovery wrapper';
    END IF;

    IF has_function_privilege('anon', 'private.get_broadcast_job_cards()', 'EXECUTE') THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: safe Job Card wrapper must not be executable by anon';
    END IF;

    IF NOT has_function_privilege('service_role', 'private.get_broadcast_job_cards()', 'EXECUTE') THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: service_role must retain EXECUTE because it retains SELECT on public.broadcast_jobs';
    END IF;

    SELECT
        p.prosrc,
        pg_catalog.pg_get_functiondef(p.oid),
        p.prosecdef
    INTO v_src, v_def, v_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.get_broadcast_job_cards()'::regprocedure;

    IF v_src IS NULL OR v_secdef IS NOT TRUE
       OR position('private.get_broadcast_eligible_craftsmen' IN v_src) = 0
       OR position('auth.uid()' IN v_src) = 0
    THEN
        RAISE EXCEPTION 'DISCOVERY_WRAPPER_ERROR: safe Job Card wrapper contract is incomplete';
    END IF;

    -- No financial column may be projected by the wrapper or the view.
    IF position('available_balance' IN v_def) > 0
       OR position('promotion_credit_id' IN v_def) > 0
       OR position('promotion_coverage_amount' IN v_def) > 0
       OR position('net_craftsman_fee' IN v_def) > 0 THEN
        RAISE EXCEPTION 'DISCOVERY_WRAPPER_ERROR: safe Job Card wrapper must not expose financial eligibility fields';
    END IF;

    -- ---- 9.6 runtime fanout setting ---------------------------------
    IF NOT EXISTS (
        SELECT 1 FROM public.platform_settings ps
        WHERE ps.key = 'job_broadcast_notification_fanout_limit'
    ) THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: job_broadcast_notification_fanout_limit setting was not bootstrapped';
    END IF;

    v_fanout_limit := private.get_integer_platform_setting(
        'job_broadcast_notification_fanout_limit', 1, 5000
    );

    IF v_fanout_limit < 1 OR v_fanout_limit > 5000 THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: job_broadcast_notification_fanout_limit must be between 1 and 5000';
    END IF;

    -- The key is intentionally NOT client-readable. This reads the REAL
    -- policy definition: a literal-to-literal comparison could never fail.
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND tablename  = 'platform_settings'
          AND policyname = 'platform_settings_read'
          AND COALESCE(qual, '') LIKE '%job_broadcast_notification_fanout_limit%'
    ) THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: internal fanout key must not be in the client-readable allowlist';
    END IF;

    -- ---- 9.7 bounded recipient projection ---------------------------
    IF to_regprocedure('private.job_broadcast_recipients(uuid)') IS NOT NULL THEN
        RAISE EXCEPTION 'CONTRACT_ERROR: obsolete job_broadcast_recipients(uuid) overload must be removed';
    END IF;

    SELECT p.prosrc, p.prosecdef, p.provolatile::text
    INTO v_src, v_secdef, v_volatile
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.job_broadcast_recipients(uuid,integer)'::regprocedure;

    -- [FIX-15] NOTE: v_src is prosrc = the function BODY. The signature
    -- (uuid, integer) is already pinned by the regprocedure cast above.
    -- The body must CONSUME the caller-supplied limit (the identifier token
    -- 'p_limit' appears only if the clamp actually uses it).
    -- NEGATIVE checks for the qualified forms: a positive check for the
    -- bare form cannot distinguish it from the qualified one, because the
    -- bare form is a substring of the qualified one.
    IF v_src IS NULL OR v_secdef IS NOT TRUE
       OR position('p_limit' IN v_src) = 0
       OR position('greatest(' IN v_src) = 0
       OR position('least(' IN v_src) = 0
       OR position('pg_catalog.greatest' IN v_src) > 0
       OR position('pg_catalog.least' IN v_src) > 0
       OR position('pg_catalog.position' IN v_src) > 0
       OR position('private.get_integer_platform_setting' IN v_src) > 0
       OR position('private.get_broadcast_eligible_craftsmen' IN v_src) = 0 THEN
        RAISE EXCEPTION 'BROADCAST_RECIPIENT_ERROR: recipient wrapper must be server-only, explicitly limited, and free of direct runtime-setting reads';
    END IF;

    -- STABLE must be honest: the function takes no row lock and performs no
    -- runtime-config read, so it must not be VOLATILE.
    IF v_volatile IS DISTINCT FROM 's' THEN
        RAISE EXCEPTION
            'BROADCAST_RECIPIENT_ERROR: job_broadcast_recipients must be STABLE (provolatile=s), got %',
            v_volatile;
    END IF;

    -- ---- 9.8 broadcast trigger contract -----------------------------
    SELECT p.prosrc, p.prosecdef
    INTO v_src, v_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.notify_job_broadcast()'::regprocedure;

    IF v_src IS NULL OR v_secdef IS NOT TRUE
       OR position('BROADCAST_ISOLATION_BOUNDARY_V3_14' IN v_src) = 0
       OR position('EXCEPTION WHEN OTHERS' IN v_src) = 0
       OR position('job_broadcast_notification_fanout_limit' IN v_src) = 0
       OR position('private.job_broadcast_recipients(NEW.entity_id, v_limit)' IN v_src) = 0
       OR position('private.enqueue_notification' IN v_src) = 0
       OR position('JOB_AVAILABLE' IN v_src) = 0
       OR position('BROADCAST_TRUNCATED' IN v_src) = 0
       OR position('BROADCAST_JOB_NOT_OPEN' IN v_src) = 0
       OR position('v_failure_code' IN v_src) = 0
       OR position('RETURN NULL' IN v_src) = 0
    THEN
        RAISE EXCEPTION 'BROADCAST_TRIGGER_ERROR: fail-soft configurable bounded fanout contract is incomplete';
    END IF;

    -- ---- 9.9 public discovery view ----------------------------------
    IF has_table_privilege('anon', 'public.broadcast_jobs', 'SELECT') THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: anon must not have SELECT on public.broadcast_jobs';
    END IF;

    IF NOT has_table_privilege('authenticated', 'public.broadcast_jobs', 'SELECT')
       OR NOT has_table_privilege('service_role', 'public.broadcast_jobs', 'SELECT')
    THEN
        RAISE EXCEPTION 'PRIVILEGE_ERROR: authenticated and service_role must retain SELECT on public.broadcast_jobs';
    END IF;

    SELECT c.reloptions INTO v_reloptions
    FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.broadcast_jobs'::regclass;

    IF COALESCE((
        SELECT option_value = 'false'
        FROM pg_catalog.pg_options_to_table(COALESCE(v_reloptions, ARRAY[]::text[]))
        WHERE option_name = 'security_invoker'
        LIMIT 1
    ), FALSE) IS NOT TRUE
       OR COALESCE((
        SELECT option_value = 'true'
        FROM pg_catalog.pg_options_to_table(COALESCE(v_reloptions, ARRAY[]::text[]))
        WHERE option_name = 'security_barrier'
        LIMIT 1
    ), FALSE) IS NOT TRUE
    THEN
        RAISE EXCEPTION
            'VIEW_ERROR: public.broadcast_jobs security options are incorrect';
    END IF;

    SELECT pg_catalog.pg_get_viewdef('public.broadcast_jobs'::regclass, true)
    INTO v_src;

    IF position('private.get_broadcast_job_cards' IN v_src) = 0
       OR position('private.get_broadcast_eligible_craftsmen' IN v_src) > 0 THEN
        RAISE EXCEPTION 'VIEW_ERROR: broadcast_jobs must use the safe wrapper and not the financial canonical directly';
    END IF;

    -- ---- 9.10 publish RPC contract ----------------------------------
    SELECT p.prosrc, p.prosecdef
    INTO v_src, v_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.publish_job_with_reservation(uuid,text)'::regprocedure;

    IF v_src IS NULL OR v_secdef IS NOT TRUE
       OR position('ELIGIBILITY_BOUNDARY_MARKER' IN v_src) = 0
       OR position('private.published_job_has_eligible_craftsperson' IN v_src) = 0
       OR position('public.ST_DWithin' IN v_src) > 0
       -- [FIX-16] The pre-write craftsman-fee validation must exist.
       OR position('match_fee_craftsman_egp' IN v_src) = 0
    THEN
        RAISE EXCEPTION 'PUBLISH_VERIFY_ERROR: publish RPC financial alignment/marker/pre-write-validation contract is incomplete';
    END IF;

    -- ---- 9.11 notification type contract ---------------------------
    SELECT COALESCE(pg_catalog.array_agg(m[1] ORDER BY m[1]), ARRAY[]::text[])
    INTO v_constraint_types
    FROM pg_catalog.regexp_matches(
        (
            SELECT pg_catalog.pg_get_constraintdef(c.oid, true)
            FROM pg_catalog.pg_constraint c
            WHERE c.conrelid = 'public.notifications'::regclass
              AND c.conname = 'notifications_type_known'
              AND c.contype = 'c'
        ),
        $$'([^']+)'::text$$,
        'g'
    ) AS r(m);

    IF v_constraint_types IS DISTINCT FROM ARRAY[
        'CORRECTION_REQUIRED','JOB_AVAILABLE','JOB_EXPIRED','KYC_APPROVED',
        'KYC_REJECTED','KYC_SUBMITTED','KYC_SUSPENDED','MATCH_CREATED'
    ]::text[] THEN
        RAISE EXCEPTION
            'CONSTRAINT_DRIFT: notifications_type_known final member set is unexpected: %',
            v_constraint_types;
    END IF;

    IF NOT ('JOB_AVAILABLE' = ANY (private.critical_push_notification_types())) THEN
        RAISE EXCEPTION
            'ALLOWLIST_ERROR: JOB_AVAILABLE missing from critical_push_notification_types()';
    END IF;

    -- ---- 9.12 hot-path index ---------------------------------------
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
        WHERE i.indrelid = 'public.craftsman_profiles'::regclass
          AND idx.relname = 'idx_craftsman_base_location_geog'
          AND i.indisready
          AND i.indisvalid
    ) THEN
        RAISE EXCEPTION
            'INDEX_ERROR: idx_craftsman_base_location_geog is not ready/valid';
    END IF;

    RAISE NOTICE
        'BROADCAST/DISCOVERY v3.14.1 VERIFIED: publish alignment with pre-write setting validation, server-only internals, safe discovery wrapper, isolated configurable fail-soft bounded fanout, honest STABLE recipient projection, and no schema-qualified keyword constructs.';
END;
$verify$;
COMMIT;
-- ============================================================================
-- POST-EXECUTION VERIFICATION (run manually after COMMIT)
-- ============================================================================
-- 0) MANDATORY PRE-FLIGHT LINT:
--
--      for token in greatest least position; do
--        grep -nE "pg_catalog[[:space:]]*\\.[[:space:]]*${token}[[:space:]]*\\(" v3.14.1.sql \
--          && { echo "BLOCKER: SQL grammar construct is schema-qualified: ${token}"; exit 1; }
--      done
--      echo "lint ok"
--
-- 1) 30-SECOND PARSE PROBE — run before the migration if anything looks off.
--    It is intentionally outside the transaction, because a failing migration
--    can never reach post-COMMIT probes:
--
--      SELECT least(1,2);                     -- must succeed
--      SELECT greatest(1,2);                  -- must succeed
--      SELECT position('b' IN 'abc');         -- must succeed
--      SELECT round(1.5,2);                   -- must succeed
--      SELECT pg_catalog.round(1.5,2);        -- must succeed (real function)
--      SELECT pg_catalog.floor(1.5::float8);  -- must succeed (real function)
--
-- 2) View security options must include BOTH entries:
--    SELECT reloptions FROM pg_catalog.pg_class
--    WHERE oid = 'public.broadcast_jobs'::regclass;
--    Expected: {security_invoker=false, security_barrier=true}
--
-- 3) Publish alignment / no direct discovery query / pre-write validation:
--    SELECT position('ELIGIBILITY_BOUNDARY_MARKER' IN prosrc) AS marker,
--           position('public.ST_DWithin'          IN prosrc) AS legacy_query,
--           position('match_fee_craftsman_egp'    IN prosrc) AS prewrite_gate
--    FROM pg_catalog.pg_proc
--    WHERE oid='public.publish_job_with_reservation(uuid,text)'::regprocedure;
--    Expected: marker > 0, legacy_query = 0, prewrite_gate > 0.
--
-- 4) search_path really locked to empty (EYE CHECK; no in-migration assertion
--    exists for this, deliberately — see [FIX-12]):
--    SELECT p.proname, p.proconfig
--    FROM pg_catalog.pg_proc p
--    WHERE p.oid IN (
--        'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'::regprocedure,
--        'private.job_broadcast_recipients(uuid,integer)'::regprocedure,
--        'private.notify_job_broadcast()'::regprocedure,
--        'private.get_broadcast_job_cards()'::regprocedure,
--        'public.publish_job_with_reservation(uuid,text)'::regprocedure
--    );
--    Expected: a search_path element is present with an EMPTY value
--    (rendered as search_path= or search_path="" per GUC quoting rules).
--    The value must be EMPTY, not public.
--
-- 5) Recipient projection honesty + no qualified keyword constructs:
--    SELECT provolatile,
--           position('pg_catalog.least'    IN prosrc) AS bad_least,
--           position('pg_catalog.greatest' IN prosrc) AS bad_greatest
--    FROM pg_catalog.pg_proc
--    WHERE oid='private.job_broadcast_recipients(uuid,integer)'::regprocedure;
--    Expected: provolatile='s', bad_least=0, bad_greatest=0.
--
-- 6) Runtime fanout setting:
--    SELECT key, value, description, updated_at FROM public.platform_settings
--    WHERE key='job_broadcast_notification_fanout_limit';
--    Expected after application when the key was previously absent: 500.
--    If an existing configured value is present, INSERT ... ON CONFLICT preserves it;
--    the server-side reader enforces the supported range 1..5000.
--
-- 7) Internal key really is not client-readable:
--    SELECT policyname, qual FROM pg_catalog.pg_policies
--    WHERE schemaname='public' AND tablename='platform_settings';
--    Expected: platform_settings_read does NOT mention the fanout key.
--
-- 8) Geography index:
--    SELECT indexdef FROM pg_indexes
--    WHERE schemaname='public' AND tablename='craftsman_profiles'
--      AND indexname='idx_craftsman_base_location_geog';
--
-- 9) Functional Lab verification matrix (V3.14.1):
--    A. VERIFIED — APPROVED + AVAILABLE + craft + area + radius + sufficient
--       wallet => canonical eligible + Job Card + JOB_AVAILABLE notification.
--    B. VERIFIED — same candidate with insufficient wallet and no covering
--       credit => zero canonical rows + no JOB_AVAILABLE notification.
--    C. NOT RUN — partial/full craftsman promotion credit end-to-end.
--    D. VERIFIED — closed/matched/expired Job is not discoverable; direct
--       missing-job and NULL-auth negatives also verified.
--    E. VERIFIED — NULL auth identity discovery negative: FALSE + zero feed rows.
--    F. VERIFIED — malformed fanout setting => publish committed,
--       JOB_BROADCAST_FAILED audited, WARNING emitted.
--    G. VERIFIED — fanout limit 1 with 2 eligible craftsmen =>
--       eligible_total=2, recipients_queued=1, truncated=true; live discovery
--       still exposed the second eligible craftsman.
--
-- 10) REGRESSION TESTS — VERIFIED IN LAB
--    H. VERIFIED — malformed job_broadcast_notification_fanout_limit => publish
--       COMMITTED normally; JOB_BROADCAST_FAILED reason was
--       BROADCAST_NOTIFICATION_FANOUT_FAILED with broadcast_limit IS NULL;
--       setting restored.
--    I. VERIFIED — PUBLISH_JOB_RESERVED against a non-OPEN Job =>
--       reason BROADCAST_JOB_NOT_OPEN, not the generic fanout code.
--    J. VERIFIED — malformed match_fee_craftsman_egp => result='error' with
--       error_code='CONFIG_ERROR'; Job remained DRAFT; no reservation,
--       financial operation, or PUBLISH_JOB_RESERVED audit was created;
--       setting restored.
--    K. VERIFIED — malformed match_radius_meters => configuration error before
--       reservation/financial writes; Job remained DRAFT and setting restored.
--
-- 11) PERFORMANCE EVIDENCE — LAB
--    A. EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM public.broadcast_jobs;
--       under an authenticated eligible Craftsman returned 1 row in 32.866 ms
--       with 2927 shared-buffer hits. This wrapper-level measurement is
--       workload-specific and is not a Production SLA.
--    B. Direct audit INSERT probe with the broadcast trigger measured
--       notify_job_broadcast_after_publish_audit at 36.050 ms in one sample;
--       this was used to confirm the trigger is the dominant portion of the
--       probe path, not as a percentile claim.
--    C. 100-sample rolled-back benchmark for the synchronous fanout path:
--       min=0.283 ms, avg=0.842 ms, p50=0.388 ms, p95=1.193 ms,
--       p99=2.446 ms, max=38.456 ms. These numbers describe the tested Lab
--       workload only. Production-scale contention/capacity remains separate.
--
-- 12) TRUE concurrent Accept race — VERIFIED IN LAB for V3.14.1.
--    Two funded eligible craftsmen attempted the same Job concurrently.
--    Exactly one Match/MATCH operation was committed; the other accept
--    returned INVALID_JOB_STATE; exactly two MATCH_FEE ledger rows existed.
--    The canonical projection remains intentionally non-locking;
--    private.accept_job_match_core() remains authoritative under its
--    Job/wallet locks.
--
-- 13) PRODUCTION BOUNDARY SNAPSHOT — READ-ONLY INSPECTION ON 2026-10-01
--    Current Production state observed before application of this artifact:
--      * public.broadcast_jobs VIEW exists.
--      * v3.14.1 private.get_broadcast_eligible_craftsmen is absent.
--      * v3.14.1 private.job_broadcast_recipients is absent.
--      * v3.14.1 private.notify_job_broadcast is absent.
--      * notify_job_broadcast_after_publish_audit is absent.
--      * idx_craftsman_base_location_geog is absent.
--      * job_broadcast_notification_fanout_limit is absent.
--      * Existing Production settings observed: match_fee_craftsman_egp=20 and
--        match_radius_meters=5000.
--    This snapshot is evidence that the alignment has NOT been applied to
--    Production as of the inspection time. It is not a future-state guarantee.
--
-- 14) PRODUCTION APPLICATION CONTRACT
--    * Apply this artifact only as an explicit, human-controlled Production
--      deployment step after reviewing the current Production boundary.
--    * Re-run the mandatory pre-flight lint immediately before execution.
--    * Do not infer Production verification from the successful Lab run; perform
--      the post-application catalog/security/function checks separately.
--    * Real FCM/provider delivery, promotion-credit runtime coverage, and
--      Production-scale/contended performance remain separately gated.
-- ============================================================================