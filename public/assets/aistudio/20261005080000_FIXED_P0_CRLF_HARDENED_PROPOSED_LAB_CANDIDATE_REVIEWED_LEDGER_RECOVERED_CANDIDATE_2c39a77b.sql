-- ============================================================================
-- Craftsmen Marketplace — Custom Provider Radius v1.0.8 FIXED P0
-- Production-bound migration candidate
-- Verification status: PROPOSED / NOT LAB-VERIFIED / NOT PRODUCTION-APPLIED
-- ============================================================================
-- Purpose
--   Introduce a server-enforced provider-specific matching radius and move
--   eligibility decisions away from the legacy global match_radius_meters.
--
-- Contract
--   - custom_match_radius_meters: 300.00 .. 5000.00 meters.
--   - Default/backfill: 5000.00 meters.
--   - Provider radius is authoritative for NEW matching decisions.
--   - Historical Matches are unchanged.
--   - Radius changes are audited with before/after/actor/source/time and apply
--     only to NEW matching decisions.
--   - platform_settings.match_radius_meters is retained as a legacy internal row
--     for compatibility/documentation only; it is NOT an eligibility source and
--     is no longer exposed through the authenticated platform-settings read policy.
--
-- v1.0.8 HARDENING
--   - Discovery dependency is now fail-closed: the Production-verified
--     get_broadcast_job_cards() source and public.broadcast_jobs view must
--     remain the canonical delegation path; any source drift aborts before
--     the sensitive function replacements.
--   - The publish wrapper check is whitespace-tolerant but semantically strict:
--     it must still delegate the same four canonical arguments
--     (ARRAY[p_job_id], NULL, TRUE, TRUE).
--   - The correction-aware craftsman guard is treated as an order-sensitive
--     dependency. The expected post-correction source is fingerprinted, the
--     correction RPC dependency is required, and the radius-aware invariants
--     are re-asserted after replacement. Any later CREATE OR REPLACE of this
--     protected guard MUST carry the provider-radius invariants forward.
--   - The legacy match_radius_meters row remains stored, but the authenticated
--     platform_settings_read policy no longer exposes that obsolete global
--     radius value. The policy baseline is itself fail-closed before alteration.
--   - Source-pinned reconstruction blocks normalize CRLF/LF representation on
--     both the runtime function source and the expected replacement blocks;
--     occurrence-count fences remain fail-closed.
--   - Reconstructed function security posture is explicitly re-asserted from
--     pg_proc: SECURITY DEFINER must remain true and search_path must remain
--     pinned to the empty path on the three sensitive CREATE OR REPLACE targets.
--   - A post-change residual-reader sweep fails closed if any function, view,
--     materialized view, or policy still references match_radius_meters as a
--     live source after the migration.
--   - The legacy match_radius_meters row description is converted to an explicit
--     legacy/non-authoritative description using a pinned old-description guard.
--   - Lab concurrency verification defines the provider-radius ordering rule:
--     any NEW Accept whose effective decision point occurs after the radius
--     update commits MUST use the new radius. Overlapping pre-commit Accepts
--     are evaluated by their observed ordering and must not be labeled a race
--     defect merely because they observed the prior committed value.
--   - Residual-reader verification matches the quoted SQL literal 'match_radius_meters'
--     instead of a substring, preventing false positives from the new identifier
--     custom_match_radius_meters while still catching direct legacy-setting readers.
--   - The SECURITY DEFINER/search_path assertion accepts both PostgreSQL catalog
--     representations used by the project's existing migration evidence:
--     search_path= and search_path="".
--   - FIX P0: SQL POSITION is a grammar construct, not a schema-qualified catalog function;
--     all executable POSITION checks use unqualified position(...) syntax.
--   - The legacy row value is intentionally not asserted after migration because
--     it is no longer authoritative; only the row's continued existence and its
--     corrected non-authoritative description are part of the migration contract.
--
-- REQUIRES (HARD, ORDER-SENSITIVE)
--   1) The correction workflow migration that established the fingerprinted
--      correction-aware guard MUST already be applied. If the guard is still
--      on a pre-correction source, this migration MUST fail at the fingerprint
--      gate and MUST NOT attempt a blind reconstruction.
--   2) Any future migration that CREATE OR REPLACEs
--      private.guard_craftsman_client_update() MUST preserve the
--      custom_match_radius_meters client-guard invariants. Migration history
--      is not a substitute for carry-forward protection.
--   3) Discovery MUST remain delegated through
--      private.get_broadcast_job_cards() ->
--      private.get_broadcast_eligible_craftsmen(). If that source ever drifts
--      into an independent radius source, this migration MUST fail closed.
--   4) The discovery wrapper fingerprint below was verified directly against the
--      current Production target in READ-ONLY mode before this artifact was
--      delivered: 702 bytes, md5 91580c1ccf4eff21584fda246f5b0ae3.
--      A different current target source is a hard stop and requires a fresh
--      source review; do not weaken the fingerprint to make the migration pass.
--
-- Change mechanism
--   Existing sensitive functions are updated from their CURRENT production
--   source by an exact source fingerprint gate (md5(prosrc)) followed by
--   narrowly-scoped exact-string substitutions with occurrence-count fences.
--   This is intentionally fail-closed: any source drift or marker mismatch
--   aborts the migration before a function is replaced. The previous v1.0.1
--   range-deletion patches are NOT used. The transformation is limited to
--   removing the legacy global-radius source and changing the provider-radius
--   input; financial, wallet, promotion, idempotency, locking, and audit logic
--   is preserved and explicitly fenced.
--
-- Repeat-safety
--   REPEAT PREVENTED BY THE ACTUAL MIGRATION-APPLICATION MECHANISM.
--   This migration is one-time/non-repeatable at SQL level: an existing radius
--   column is a hard preflight failure. supabase db push migration history is
--   the mechanism that prevents duplicate application in the established
--   workflow.
-- ============================================================================

BEGIN;
-- ============================================================================
-- 0. PRE-FLIGHT — CURRENT SCHEMA + SOURCE FINGERPRINTS
-- ============================================================================
DO $preflight$
DECLARE
    v_hash text;
    v_len  integer;
    v_src  text;
    v_view_def text;
    v_policy_qual text;
    v_policy_keys text[];
BEGIN
    IF pg_catalog.to_regclass('public.craftsman_profiles') IS NULL
       OR pg_catalog.to_regclass('public.jobs') IS NULL
       OR pg_catalog.to_regclass('public.audit_logs') IS NULL
       OR pg_catalog.to_regclass('public.platform_settings') IS NULL
    THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: required baseline tables are missing';
    END IF;

    IF pg_catalog.to_regprocedure('private.guard_craftsman_client_update()') IS NULL
       OR pg_catalog.to_regprocedure('private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)') IS NULL
       OR pg_catalog.to_regprocedure('private.accept_job_match_core(uuid,text)') IS NULL
       OR pg_catalog.to_regprocedure('public.publish_job_with_reservation(uuid,text)') IS NULL
       OR pg_catalog.to_regprocedure('private.published_job_has_eligible_craftsperson(uuid)') IS NULL
       OR pg_catalog.to_regprocedure('private.get_broadcast_job_cards()') IS NULL
       OR pg_catalog.to_regprocedure('public.save_craftsman_correction(uuid,jsonb)') IS NULL
    THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: required matching/publish/guard functions are missing';
    END IF;

    IF pg_catalog.to_regclass('private.craftsman_correction_write_contexts') IS NULL
       OR pg_catalog.to_regclass('private.admin_kyc_write_contexts') IS NULL
    THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: trusted KYC write-context tables are missing';
    END IF;

    IF pg_catalog.to_regclass('public.broadcast_jobs') IS NULL THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: public.broadcast_jobs discovery view is missing';
    END IF;

    -- The authenticated settings policy is part of the client-visible contract.
    -- Pin its current Production baseline before removing only the obsolete
    -- global-radius key; any unexpected policy drift must abort rather than
    -- silently replacing newer policy entries.
    SELECT pg_catalog.pg_get_expr(pol.polqual, pol.polrelid)
    INTO v_policy_qual
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class cls
      ON cls.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace nsp
      ON nsp.oid = cls.relnamespace
    WHERE nsp.nspname = 'public'
      AND cls.relname = 'platform_settings'
      AND pol.polname = 'platform_settings_read';

    SELECT COALESCE(
               pg_catalog.array_agg(m[1] ORDER BY m[1]),
               ARRAY[]::text[]
           )
    INTO v_policy_keys
    FROM pg_catalog.regexp_matches(
        COALESCE(v_policy_qual, ''),
        $re$'([^']+)'$re$,
        'g'
    ) AS m;

    IF v_policy_qual IS NULL
       OR v_policy_keys IS DISTINCT FROM ARRAY[
            'chat_message_max_length',
            'chat_rate_limit_count',
            'chat_rate_limit_window_seconds',
            'communication_window_hours',
            'job_open_window_minutes',
            'match_fee_craftsman_egp',
            'match_fee_customer_egp',
            'match_radius_meters',
            'min_top_up_egp'
       ]::text[]
    THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: platform_settings_read policy baseline changed unexpectedly';
    END IF;

    -- Discovery source is an upstream dependency even though this migration
    -- does not replace it. Pin the Production-baseline wrapper source so a
    -- future independent radius implementation fails closed instead of
    -- producing a discovery/accept mismatch.
    SELECT md5(prosrc), length(prosrc), prosrc
    INTO v_hash, v_len, v_src
    FROM pg_catalog.pg_proc
    WHERE oid = 'private.get_broadcast_job_cards()'::regprocedure;

    IF v_hash IS DISTINCT FROM '91580c1ccf4eff21584fda246f5b0ae3'
       OR v_len IS DISTINCT FROM 702 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: get_broadcast_job_cards() hash=% len=%', v_hash, v_len;
    END IF;

    IF position('private.get_broadcast_eligible_craftsmen(' IN COALESCE(v_src, '')) = 0
       OR position('auth.uid()' IN COALESCE(v_src, '')) = 0
       OR position('match_radius_meters' IN COALESCE(v_src, '')) > 0
       OR position('public.platform_settings' IN COALESCE(v_src, '')) > 0
    THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: get_broadcast_job_cards() is not the verified canonical discovery delegation';
    END IF;

    SELECT pg_catalog.pg_get_viewdef('public.broadcast_jobs'::pg_catalog.regclass, true)
    INTO v_view_def;
    IF position('private.get_broadcast_job_cards()' IN COALESCE(v_view_def, '')) = 0
       OR position('match_radius_meters' IN COALESCE(v_view_def, '')) > 0
    THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: public.broadcast_jobs no longer points directly to the canonical discovery wrapper';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute
        WHERE attrelid = 'public.craftsman_profiles'::regclass
          AND attname = 'custom_match_radius_meters'
          AND NOT attisdropped
    ) THEN
        RAISE EXCEPTION
            'SCHEMA_DRIFT: custom_match_radius_meters already exists; refusing duplicate/unknown state';
    END IF;

    -- Current Production READ-ONLY fingerprints captured before this migration.
    -- Any drift means the source must be re-reviewed rather than patched blindly.
    SELECT md5(prosrc), length(prosrc)
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc
    WHERE oid = 'private.guard_craftsman_client_update()'::regprocedure;
    IF v_hash IS DISTINCT FROM '927ad0855963b61df4b0bd66a13ebd86'
       OR v_len IS DISTINCT FROM 5777 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: guard_craftsman_client_update() hash=% len=%', v_hash, v_len;
    END IF;

    SELECT md5(prosrc), length(prosrc)
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc
    WHERE oid = 'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'::regprocedure;
    IF v_hash IS DISTINCT FROM '43963b98726f5dd2b2147499effbafc3'
       OR v_len IS DISTINCT FROM 8063 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: get_broadcast_eligible_craftsmen() hash=% len=%', v_hash, v_len;
    END IF;

    SELECT md5(prosrc), length(prosrc)
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc
    WHERE oid = 'private.accept_job_match_core(uuid,text)'::regprocedure;
    IF v_hash IS DISTINCT FROM '144f8317f52a9c0c5b843e4cc2f1f9f5'
       OR v_len IS DISTINCT FROM 30082 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: accept_job_match_core() hash=% len=%', v_hash, v_len;
    END IF;

    SELECT md5(prosrc), length(prosrc)
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc
    WHERE oid = 'public.publish_job_with_reservation(uuid,text)'::regprocedure;
    IF v_hash IS DISTINCT FROM 'cba334158441e6e16db0e826943fa70a'
       OR v_len IS DISTINCT FROM 31410 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: publish_job_with_reservation() hash=% len=%', v_hash, v_len;
    END IF;

    SELECT md5(prosrc), length(prosrc)
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc
    WHERE oid = 'private.published_job_has_eligible_craftsperson(uuid)'::regprocedure;
    IF v_hash IS DISTINCT FROM '9af6c557fdba507fd1ff115fa1c3aeb8'
       OR v_len IS DISTINCT FROM 295 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: published_job_has_eligible_craftsperson() hash=% len=%', v_hash, v_len;
    END IF;
END;
$preflight$;
-- ============================================================================
-- 1. SCHEMA — PROVIDER RADIUS
-- ============================================================================
ALTER TABLE public.craftsman_profiles
    ADD COLUMN custom_match_radius_meters numeric(8,2)
        NOT NULL DEFAULT 5000.00;
ALTER TABLE public.craftsman_profiles
    ADD CONSTRAINT craftsman_custom_match_radius_bounds
    CHECK (
        custom_match_radius_meters >= 300.00
        AND custom_match_radius_meters <= 5000.00
    );
COMMENT ON COLUMN public.craftsman_profiles.custom_match_radius_meters
IS 'Server-enforced provider-specific matching radius in meters. Valid range 300.00..5000.00. Authoritative for NEW matching decisions; historical Matches are unaffected.';
-- ============================================================================
-- 2. CLIENT SETTINGS POLICY — REMOVE OBSOLETE GLOBAL RADIUS FROM READ SURFACE
-- ============================================================================
-- Keep the legacy platform_settings row for compatibility/documentation, but
-- stop authenticated clients from seeing a global radius value that is no
-- longer authoritative. The pre-flight gate above pins the full current policy
-- baseline, so this ALTER POLICY cannot silently discard newer entries.
ALTER POLICY platform_settings_read
ON public.platform_settings
USING (
    key = ANY (ARRAY[
        'match_fee_customer_egp'::text,
        'match_fee_craftsman_egp'::text,
        'job_open_window_minutes'::text,
        'communication_window_hours'::text,
        'min_top_up_egp'::text,
        'chat_message_max_length'::text,
        'chat_rate_limit_count'::text,
        'chat_rate_limit_window_seconds'::text
    ])
);
-- The legacy row remains stored for compatibility, but its old description is
-- now false under the provider-specific-radius contract. Pin the expected old
-- description and require exactly one update so metadata drift fails closed.
DO $legacy_description$
DECLARE
    v_count integer;
BEGIN
    UPDATE public.platform_settings
    SET description = 'Legacy global radius — NO LONGER USED. Provider radius is stored on craftsman_profiles.custom_match_radius_meters.'
    WHERE key = 'match_radius_meters'
      AND description = 'Default eligibility radius around craftsman base location';

    GET DIAGNOSTICS v_count = ROW_COUNT;

    IF v_count <> 1 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: match_radius_meters legacy description baseline changed; expected exactly 1 row to update, got %',
            v_count;
    END IF;
END;
$legacy_description$;
-- ============================================================================
-- 3. GUARD — FULL CREATE OR REPLACE FROM THE CURRENT CORRECTION-AWARE SOURCE
-- ============================================================================
-- Radius is editable by the provider where the current approved-profile
-- contract permits ordinary profile edits. Correction SAVE/RESUBMIT must not
-- silently modify it because radius is not one of the supported correction
-- fields. The explicit checks below close that path.
CREATE OR REPLACE FUNCTION private.guard_craftsman_client_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_correction_operation text;
BEGIN
    -- Trusted server contexts (for example SQL editor / service_role) pass.
    IF auth.uid() IS NULL THEN
        RETURN NEW;
    END IF;

    -- Administrative writes are governed separately by the KYC write fence.
    IF private.auth_is_admin() THEN
        RETURN NEW;
    END IF;

    SELECT c.operation
    INTO v_correction_operation
    FROM private.craftsman_correction_write_contexts c
    WHERE c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.actor_id = auth.uid()
      AND c.craftsman_id = OLD.id
    ORDER BY c.created_at DESC
    LIMIT 1;

    IF v_correction_operation IS NOT NULL THEN
        -- Identity and creation timestamp are immutable in every context.
        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
            RAISE EXCEPTION
                'Craftsman identity and creation timestamp are immutable';
        END IF;

        -- KYC state/reasons remain server-controlled.
        IF NEW.kyc_status IS DISTINCT FROM OLD.kyc_status
           OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
           OR NEW.suspension_reason IS DISTINCT FROM OLD.suspension_reason
           OR NEW.delay_reason IS DISTINCT FROM OLD.delay_reason THEN
            RAISE EXCEPTION
                'Craftsman KYC status and review reasons are controlled by the review lifecycle';
        END IF;

        IF v_correction_operation = 'SAVE' THEN
            -- SAVE may change only the supported correction fields.
            IF NEW.primary_craft_id IS DISTINCT FROM OLD.primary_craft_id
               OR NEW.is_available IS DISTINCT FROM OLD.is_available
               OR NEW.review_round IS DISTINCT FROM OLD.review_round
               OR NEW.custom_match_radius_meters IS DISTINCT FROM OLD.custom_match_radius_meters THEN
                RAISE EXCEPTION
                    'Correction SAVE cannot change specialty, availability, provider radius, or review_round';
            END IF;

            RETURN NEW;
        END IF;

        IF v_correction_operation = 'RESUBMIT' THEN
            -- RESUBMIT changes only the review round, exactly once.
            IF NEW.primary_craft_id IS DISTINCT FROM OLD.primary_craft_id
               OR NEW.is_available IS DISTINCT FROM OLD.is_available
               OR NEW.custom_match_radius_meters IS DISTINCT FROM OLD.custom_match_radius_meters
               OR (
                    CASE
                        WHEN NEW.base_location IS NULL THEN NULL
                        ELSE pg_catalog.encode(
                            public.ST_AsEWKB(NEW.base_location),
                            'hex'
                        )
                    END
                    IS DISTINCT FROM
                    CASE
                        WHEN OLD.base_location IS NULL THEN NULL
                        ELSE pg_catalog.encode(
                            public.ST_AsEWKB(OLD.base_location),
                            'hex'
                        )
                    END
               )
               OR NEW.base_location_address IS DISTINCT FROM OLD.base_location_address
               OR NEW.national_id_front_url IS DISTINCT FROM OLD.national_id_front_url
               OR NEW.national_id_back_url IS DISTINCT FROM OLD.national_id_back_url
               OR NEW.review_round IS DISTINCT FROM (OLD.review_round + 1) THEN
                RAISE EXCEPTION
                    'Correction RESUBMIT may only increment review_round by one';
            END IF;

            RETURN NEW;
        END IF;

        RAISE EXCEPTION
            'CORRECTION_CONTEXT_ERROR: unsupported correction operation %',
            v_correction_operation;
    END IF;

    -- ------------------------------------------------------------------------
    -- Existing direct-client state matrix (preserved).
    -- ------------------------------------------------------------------------
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       OR NEW.suspension_reason IS DISTINCT FROM OLD.suspension_reason
       OR NEW.delay_reason IS DISTINCT FROM OLD.delay_reason
       OR NEW.review_round IS DISTINCT FROM OLD.review_round THEN
        RAISE EXCEPTION
            'Craftsman review metadata is controlled by admin/trusted operations';
    END IF;

    -- The ONLY direct client-side KYC status transition is DRAFT ->
    -- PENDING_REVIEW. No self-approval, no self-rejection, no suspension escape.
    IF NEW.kyc_status IS DISTINCT FROM OLD.kyc_status THEN
        IF NOT (
            OLD.kyc_status = 'DRAFT'
            AND NEW.kyc_status = 'PENDING_REVIEW'
        ) THEN
            RAISE EXCEPTION
                'Craftsman cannot transition KYC status % -> % directly',
                OLD.kyc_status,
                NEW.kyc_status;
        END IF;
    END IF;

    IF OLD.kyc_status = 'PENDING_REVIEW' THEN
        RAISE EXCEPTION
            'Profile is under review and is read-only; corrections require the correction workflow';
    ELSIF OLD.kyc_status = 'REJECTED' THEN
        RAISE EXCEPTION
            'Rejected profiles cannot be edited through the current correction workflow; rejected-profile correction requires a separate workflow';
    ELSIF OLD.kyc_status = 'SUSPENDED' THEN
        RAISE EXCEPTION
            'Suspended craftsmen cannot edit their profile';
    ELSIF OLD.kyc_status = 'APPROVED' THEN
        IF NEW.primary_craft_id IS DISTINCT FROM OLD.primary_craft_id
           OR NEW.national_id_front_url IS DISTINCT FROM OLD.national_id_front_url
           OR NEW.national_id_back_url IS DISTINCT FROM OLD.national_id_back_url THEN
            RAISE EXCEPTION
                'Approved craftsmen may only change availability, base location, and provider radius (specialty changes go through the dedicated workflow)';
        END IF;
    END IF;

    RETURN NEW;
END;
$function$;
-- CREATE OR REPLACE preserves the existing owner and ACL of the function.

-- Hard cross-migration dependency: the correction workflow RPC must already
-- exist, and this migration's replacement must preserve the provider-radius
-- guard invariants that the correction path must not bypass. Any future
-- CREATE OR REPLACE of this protected guard must carry this invariant forward.
DO $verify_guard_dependency$
DECLARE
    v_guard_src text;
BEGIN
    IF pg_catalog.to_regprocedure('public.save_craftsman_correction(uuid,jsonb)') IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: correction workflow RPC is missing; provider-radius guard ordering is unsafe';
    END IF;

    SELECT p.prosrc
    INTO v_guard_src
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.guard_craftsman_client_update()'::regprocedure;

    IF position('NEW.custom_match_radius_meters IS DISTINCT FROM OLD.custom_match_radius_meters' IN COALESCE(v_guard_src, '')) = 0
       OR position('Correction SAVE cannot change specialty, availability, provider radius, or review_round' IN COALESCE(v_guard_src, '')) = 0
       OR position('Approved craftsmen may only change availability, base location, and provider radius' IN COALESCE(v_guard_src, '')) = 0
    THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: correction workflow exists but the radius-aware client guard invariants are missing';
    END IF;
END;
$verify_guard_dependency$;
-- ============================================================================
-- 4. AUDIT — PROVIDER RADIUS CHANGES
-- ============================================================================
CREATE OR REPLACE FUNCTION private.audit_craftsman_radius_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_actor_id     uuid;
    v_actor_source text;
BEGIN
    IF NEW.custom_match_radius_meters IS NOT DISTINCT FROM OLD.custom_match_radius_meters THEN
        RETURN NEW;
    END IF;

    v_actor_id := auth.uid();

    IF v_actor_id IS NOT NULL THEN
        v_actor_source := 'AUTH_UID';
    ELSE
        SELECT c.actor_id
        INTO v_actor_id
        FROM private.admin_kyc_write_contexts c
        WHERE c.backend_pid = pg_catalog.pg_backend_pid()
          AND c.craftsman_id = NEW.id
        ORDER BY c.created_at DESC
        LIMIT 1;

        IF v_actor_id IS NOT NULL THEN
            v_actor_source := 'ADMIN_WRITE_CONTEXT';
        ELSE
            v_actor_source := 'SYSTEM_TRUSTED_WRITE';
        END IF;
    END IF;

    INSERT INTO public.audit_logs (
        actor_id,
        action,
        entity_type,
        entity_id,
        payload
    ) VALUES (
        v_actor_id,
        'CRAFTSMAN_RADIUS_CHANGED',
        'craftsman',
        NEW.id,
        pg_catalog.jsonb_build_object(
            'radius_before_meters', OLD.custom_match_radius_meters,
            'radius_after_meters',  NEW.custom_match_radius_meters,
            'actor_source',         v_actor_source,
            'applies_to',           'NEW_MATCHES_ONLY',
            'changed_at',           pg_catalog.now()
        )
    );

    RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION private.audit_craftsman_radius_change() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS trg_audit_craftsman_radius_change
ON public.craftsman_profiles;
CREATE TRIGGER trg_audit_craftsman_radius_change
AFTER UPDATE OF custom_match_radius_meters
ON public.craftsman_profiles
FOR EACH ROW
WHEN (OLD.custom_match_radius_meters IS DISTINCT FROM NEW.custom_match_radius_meters)
EXECUTE FUNCTION private.audit_craftsman_radius_change();
-- ============================================================================
-- 5. BROADCAST/DISCOVERY — SOURCE-PINNED RECONSTRUCTION
-- ============================================================================
DO $patch_broadcast$
DECLARE
    v_def text;
    v_new text;
    v_old text;
BEGIN
    SELECT pg_catalog.replace(
        pg_catalog.pg_get_functiondef(
            'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'::pg_catalog.regprocedure
        ),
        E'\r\n',
        E'\n'
    ) INTO v_def;

    v_new := v_def;

    -- Remove only the two legacy global-radius declarations.
    v_old := '    v_radius_setting jsonb;' || E'\n';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: broadcast radius declaration count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    v_old := '    v_radius_meters  double precision;' || E'\n';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: broadcast radius-meter declaration count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    -- Remove only the legacy radius SELECT.
    v_old := pg_catalog.replace($src$
    SELECT ps.value INTO v_radius_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'match_radius_meters';
$src$, E'\r\n', E'\n');
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: broadcast legacy-radius SELECT count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    -- Remove only the legacy radius validation/assignment block.
    v_old := pg_catalog.replace($src$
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

$src$, E'\r\n', E'\n');
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: broadcast legacy-radius validation block count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    -- The spatial eligibility source is now provider-owned and row-specific.
    v_old := '                v_radius_meters' || E'\n';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: broadcast radius argument count changed';
    END IF;
    v_new := pg_catalog.replace(
        v_new,
        v_old,
        '                cp.custom_match_radius_meters::double precision' || E'\n'
    );

    IF position('v_radius_setting' IN v_new) > 0
       OR position('v_radius_meters' IN v_new) > 0
       OR position('WHERE ps.key = ''match_radius_meters''' IN v_new) > 0
       OR position('cp.custom_match_radius_meters::double precision' IN v_new) = 0
       OR position('v_fee_raw := (v_fee_setting #>> ''{}'')::numeric' IN v_new) = 0
       OR position('CONFIG_ERROR: match_fee_craftsman_egp must be a non-negative NUMERIC(12,2) value' IN v_new) = 0
       OR position('LEFT JOIN public.wallet_ledgers wl' IN v_new) = 0
       OR position('FROM public.customer_reservations cr' IN v_new) = 0
    THEN
        RAISE EXCEPTION 'PATCH_ERROR: broadcast reconstruction failed preservation/authority checks';
    END IF;

    EXECUTE v_new;
END;
$patch_broadcast$;
-- ============================================================================
-- 6. ACCEPT — SOURCE-PINNED RECONSTRUCTION
-- ============================================================================
DO $patch_accept$
DECLARE
    v_def text;
    v_new text;
    v_old text;
BEGIN
    SELECT pg_catalog.replace(
        pg_catalog.pg_get_functiondef(
            'private.accept_job_match_core(uuid,text)'::pg_catalog.regprocedure
        ),
        E'\r\n',
        E'\n'
    ) INTO v_def;

    v_new := v_def;

    -- Replace configuration declarations without touching fee logic.
    v_old := '    v_radius_setting JSONB;' || E'\n';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: accept radius-setting declaration count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    v_old := '    v_radius_meters     DOUBLE PRECISION;' || E'\n';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: accept radius-meter declaration count changed';
    END IF;
    v_new := pg_catalog.replace(
        v_new,
        v_old,
        '    v_craftsman_radius_meters DOUBLE PRECISION;' || E'\n'
    );

    -- Remove only the legacy radius SELECT.
    v_old := pg_catalog.replace($src$
    SELECT ps.value
    INTO v_radius_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'match_radius_meters';
$src$, E'\r\n', E'\n');
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: accept legacy-radius SELECT count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    -- Remove only the legacy radius validation/assignment block.
    v_old := pg_catalog.replace($src$
    IF v_radius_setting IS NULL
       OR (v_radius_setting #>> '{}') !~ '^[0-9]+(\.[0-9]+)?$' THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: platform setting match_radius_meters is missing or invalid';
    END IF;

    v_radius_meters := (v_radius_setting #>> '{}')::DOUBLE PRECISION;

$src$, E'\r\n', E'\n');
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: accept legacy-radius validation block count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    -- Snapshot provider radius in the same authoritative profile read used for
    -- approval/availability/craft/location checks.
    v_old := '        cp.primary_craft_id,' || E'\n' ||
             '        cp.base_location' || E'\n';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: accept craftsman SELECT snapshot marker count changed';
    END IF;
    v_new := pg_catalog.replace(
        v_new,
        v_old,
        '        cp.primary_craft_id,' || E'\n' ||
        '        cp.base_location,' || E'\n' ||
        '        cp.custom_match_radius_meters::double precision' || E'\n'
    );

    v_old := '        v_craftsman_craft_id,' || E'\n' ||
             '        v_craftsman_base_location' || E'\n';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: accept craftsman INTO snapshot marker count changed';
    END IF;
    v_new := pg_catalog.replace(
        v_new,
        v_old,
        '        v_craftsman_craft_id,' || E'\n' ||
        '        v_craftsman_base_location,' || E'\n' ||
        '        v_craftsman_radius_meters' || E'\n'
    );

    -- Server-side bounds gate is defensive; the table CHECK is authoritative
    -- for persisted rows.
    v_old := '       OR v_craftsman_base_location IS NULL' || E'\n' ||
             '       OR NOT EXISTS (';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: accept eligibility predicate marker count changed';
    END IF;
    v_new := pg_catalog.replace(
        v_new,
        v_old,
        '       OR v_craftsman_base_location IS NULL' || E'\n' ||
        '       OR v_craftsman_radius_meters < 300.00' || E'\n' ||
        '       OR v_craftsman_radius_meters > 5000.00' || E'\n' ||
        '       OR NOT EXISTS ('
    );

    v_old := '              v_radius_meters' || E'\n';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: accept radius argument count changed';
    END IF;
    v_new := pg_catalog.replace(
        v_new,
        v_old,
        '              v_craftsman_radius_meters' || E'\n'
    );

    IF position('v_radius_setting' IN v_new) > 0
       OR position('v_radius_meters' IN v_new) > 0
       OR position('WHERE ps.key = ''match_radius_meters''' IN v_new) > 0
       OR position('v_craftsman_radius_meters' IN v_new) = 0
       OR position('cp.custom_match_radius_meters::double precision' IN v_new) = 0
       OR position('v_craftsman_radius_meters < 300.00' IN v_new) = 0
       OR position('v_craftsman_radius_meters > 5000.00' IN v_new) = 0
       OR position('v_craftsman_fee_raw := (v_fee_setting #>> ''{}'')::NUMERIC' IN v_new) = 0
       OR position('LOCK CUSTOMER WALLET' IN v_new) = 0
       OR position('LOCK CRAFTSMAN WALLET' IN v_new) = 0
       OR position('INSERT INTO public.matches' IN v_new) = 0
       OR position('INSERT INTO public.wallet_ledgers' IN v_new) = 0
       OR position('SET status = ''MATCHED''' IN v_new) = 0
       OR position('MATCH_ATTEMPT_FAILED' IN v_new) = 0
    THEN
        RAISE EXCEPTION 'PATCH_ERROR: accept reconstruction failed preservation/authority checks';
    END IF;

    EXECUTE v_new;
END;
$patch_accept$;
-- ============================================================================
-- 7. PUBLISH — SOURCE-PINNED RECONSTRUCTION
-- ============================================================================
DO $patch_publish$
DECLARE
    v_def text;
    v_new text;
    v_old text;
BEGIN
    SELECT pg_catalog.replace(
        pg_catalog.pg_get_functiondef(
            'public.publish_job_with_reservation(uuid,text)'::pg_catalog.regprocedure
        ),
        E'\r\n',
        E'\n'
    ) INTO v_def;

    v_new := v_def;

    v_old := '    v_radius_setting JSONB;' || E'\n';
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: publish radius-setting declaration count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    -- Remove ONLY the legacy global-radius SELECT + validation + range-check blocks.
    v_old := pg_catalog.replace($src$
    SELECT ps.value
    INTO v_radius_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'match_radius_meters';
$src$, E'\r\n', E'\n');
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: publish legacy-radius SELECT count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    v_old := pg_catalog.replace($src$
    IF v_radius_setting IS NULL
       OR (v_radius_setting #>> '{}') !~ '^[0-9]+(\.[0-9]+)?$' THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: platform setting match_radius_meters is missing or invalid';
    END IF;
$src$, E'\r\n', E'\n');
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: publish legacy-radius validation block count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    -- Remove the separate legacy global-radius numeric range check.
    v_old := pg_catalog.replace($src$
    -- Mirrors the canonical projection's range check exactly.
    IF (v_radius_setting #>> '{}')::NUMERIC < 0
       OR (v_radius_setting #>> '{}')::NUMERIC > 100000000 THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: match_radius_meters is out of supported range';
    END IF;
$src$, E'\r\n', E'\n');
    IF pg_catalog.length(v_new) - pg_catalog.length(pg_catalog.replace(v_new, v_old, '')) <> pg_catalog.length(v_old) THEN
        RAISE EXCEPTION 'DRIFT_ERROR: publish legacy-radius range-check count changed';
    END IF;
    v_new := pg_catalog.replace(v_new, v_old, '');

    -- Critical preservation fence: fee/window logic must remain byte-for-byte
    -- present at the semantic-token level after the radius source is removed.
    IF position('v_customer_fee_raw := (v_fee_setting #>> ''{}'')::NUMERIC' IN v_new) = 0
       OR position('v_open_window_numeric := (v_window_setting #>> ''{}'')::NUMERIC' IN v_new) = 0
       OR position('v_craftsman_fee_raw := (v_craftsman_fee_setting #>> ''{}'')::NUMERIC' IN v_new) = 0
       OR position('CONFIG_ERROR: match_fee_customer_egp must be a non-negative NUMERIC(12,2) value' IN v_new) = 0
       OR position('CONFIG_ERROR: job_open_window_minutes must be a positive INT' IN v_new) = 0
       OR position('CONFIG_ERROR: match_fee_craftsman_egp must be a non-negative NUMERIC(12,2) value' IN v_new) = 0
       OR position('v_customer_fee := v_customer_fee_raw::NUMERIC(12, 2)' IN v_new) = 0
       OR position('v_open_window_minutes := v_open_window_numeric::INT' IN v_new) = 0
       OR position('v_expires_at := v_published_at' IN v_new) = 0
       OR position('INSERT INTO public.customer_reservations' IN v_new) = 0
       OR position('INSERT INTO public.financial_operations' IN v_new) = 0
       OR position('INSERT INTO public.audit_logs' IN v_new) = 0
       OR position('PUBLISH_JOB_ATTEMPT_FAILED' IN v_new) = 0
    THEN
        RAISE EXCEPTION
            'PATCH_ERROR: publish reconstruction destroyed or omitted fee/window/reservation/audit logic';
    END IF;

    IF position('v_radius_setting' IN v_new) > 0
       OR position('WHERE ps.key = ''match_radius_meters''' IN v_new) > 0
       OR position('private.published_job_has_eligible_craftsperson' IN v_new) = 0
       OR position('ELIGIBILITY_BOUNDARY_MARKER' IN v_new) = 0
    THEN
        RAISE EXCEPTION 'PATCH_ERROR: publish legacy radius source remains or eligibility gate disappeared';
    END IF;

    EXECUTE v_new;
END;
$patch_publish$;
-- ============================================================================
-- 8. PUBLISH ELIGIBILITY WRAPPER — VERIFY CANONICAL DELEGATION
-- ============================================================================
DO $verify_wrapper$
DECLARE
    v_src        text;
    v_normalized text;
BEGIN
    SELECT p.prosrc
    INTO v_src
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.published_job_has_eligible_craftsperson(uuid)'::regprocedure;

    v_normalized := pg_catalog.regexp_replace(
        COALESCE(v_src, ''),
        '--[^[:cntrl:]]*',
        '',
        'g'
    );
    v_normalized := pg_catalog.regexp_replace(
        v_normalized,
        '[[:space:]]+',
        ' ',
        'g'
    );

    IF v_src IS NULL
       OR v_normalized !~ 'private\.get_broadcast_eligible_craftsmen[[:space:]]*\([[:space:]]*ARRAY\[p_job_id\][[:space:]]*,[[:space:]]*NULL[[:space:]]*,[[:space:]]*TRUE[[:space:]]*,[[:space:]]*TRUE[[:space:]]*\)'
    THEN
        RAISE EXCEPTION
            'SELF_CHECK_FAILED: publish eligibility wrapper must delegate to canonical helper with ARRAY[p_job_id], NULL, TRUE, TRUE';
    END IF;
END;
$verify_wrapper$;
-- ============================================================================
-- 9. RADIUS + FUNCTION FORENSIC SELF-CHECKS
-- ============================================================================
DO $self_check$
DECLARE
    v_type text;
    v_default text;
    v_src text;
    v_count bigint;
    v_hash text;
    v_len integer;
    v_view_def text;
    v_policy_keys text[];
BEGIN
    -- Discovery must remain the same canonical delegation path that was pinned
    -- before the sensitive replacements. This closes the discovery/accept
    -- alignment blind spot without modifying the discovery function itself.
    SELECT md5(prosrc), length(prosrc), prosrc
    INTO v_hash, v_len, v_src
    FROM pg_catalog.pg_proc
    WHERE oid = 'private.get_broadcast_job_cards()'::regprocedure;

    IF v_hash IS DISTINCT FROM '91580c1ccf4eff21584fda246f5b0ae3'
       OR v_len IS DISTINCT FROM 702
       OR position('private.get_broadcast_eligible_craftsmen(' IN COALESCE(v_src, '')) = 0
       OR position('auth.uid()' IN COALESCE(v_src, '')) = 0
       OR position('match_radius_meters' IN COALESCE(v_src, '')) > 0
       OR position('public.platform_settings' IN COALESCE(v_src, '')) > 0
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: canonical discovery source drifted or lost provider-radius alignment';
    END IF;

    SELECT pg_catalog.pg_get_viewdef('public.broadcast_jobs'::pg_catalog.regclass, true)
    INTO v_view_def;
    IF position('private.get_broadcast_job_cards()' IN COALESCE(v_view_def, '')) = 0
       OR position('match_radius_meters' IN COALESCE(v_view_def, '')) > 0
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public.broadcast_jobs is no longer bound to the canonical discovery wrapper';
    END IF;

    SELECT pg_catalog.format_type(a.atttypid, a.atttypmod), pg_catalog.pg_get_expr(ad.adbin, ad.adrelid)
    INTO v_type, v_default
    FROM pg_catalog.pg_attribute a
    LEFT JOIN pg_catalog.pg_attrdef ad
      ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE a.attrelid = 'public.craftsman_profiles'::regclass
      AND a.attname = 'custom_match_radius_meters'
      AND NOT a.attisdropped;

    IF v_type IS DISTINCT FROM 'numeric(8,2)' THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: radius column type is %, expected numeric(8,2)', v_type;
    END IF;

    IF v_default IS NULL OR position('5000.00' IN v_default) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: radius column default is not 5000.00: %', v_default;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint
        WHERE conrelid = 'public.craftsman_profiles'::regclass
          AND conname = 'craftsman_custom_match_radius_bounds'
          AND pg_catalog.pg_get_constraintdef(oid) LIKE '%>= 300.00%'
          AND pg_catalog.pg_get_constraintdef(oid) LIKE '%<= 5000.00%'
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: radius bounds constraint is missing or malformed';
    END IF;

    SELECT count(*) INTO v_count
    FROM public.craftsman_profiles
    WHERE custom_match_radius_meters IS NULL
       OR custom_match_radius_meters < 300.00
       OR custom_match_radius_meters > 5000.00;
    IF v_count <> 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: % craftsman rows violate the radius invariant', v_count;
    END IF;

    SELECT pg_catalog.pg_get_functiondef('private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'::pg_catalog.regprocedure)
    INTO v_src;
    IF position('cp.custom_match_radius_meters::double precision' IN v_src) = 0
       OR position('v_radius_setting' IN v_src) > 0
       OR position('WHERE ps.key = ''match_radius_meters''' IN v_src) > 0
       OR position('v_fee_raw := (v_fee_setting #>> ''{}'')::numeric' IN v_src) = 0
       OR position('CONFIG_ERROR: match_fee_craftsman_egp must be a non-negative NUMERIC(12,2) value' IN v_src) = 0
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: canonical broadcast radius/fee contract is incorrect';
    END IF;

    SELECT pg_catalog.pg_get_functiondef('private.accept_job_match_core(uuid,text)'::pg_catalog.regprocedure)
    INTO v_src;
    IF position('v_craftsman_radius_meters' IN v_src) = 0
       OR position('cp.custom_match_radius_meters::double precision' IN v_src) = 0
       OR position('v_craftsman_radius_meters < 300.00' IN v_src) = 0
       OR position('v_craftsman_radius_meters > 5000.00' IN v_src) = 0
       OR position('v_radius_setting' IN v_src) > 0
       OR position('WHERE ps.key = ''match_radius_meters''' IN v_src) > 0
       OR position('INSERT INTO public.matches' IN v_src) = 0
       OR position('INSERT INTO public.wallet_ledgers' IN v_src) = 0
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: accept provider-radius or financial contract is incorrect';
    END IF;

    SELECT pg_catalog.pg_get_functiondef('public.publish_job_with_reservation(uuid,text)'::pg_catalog.regprocedure)
    INTO v_src;
    IF position('v_radius_setting' IN v_src) > 0
       OR position('WHERE ps.key = ''match_radius_meters''' IN v_src) > 0
       OR position('v_customer_fee_raw := (v_fee_setting #>> ''{}'')::NUMERIC' IN v_src) = 0
       OR position('v_open_window_numeric := (v_window_setting #>> ''{}'')::NUMERIC' IN v_src) = 0
       OR position('v_craftsman_fee_raw := (v_craftsman_fee_setting #>> ''{}'')::NUMERIC' IN v_src) = 0
       OR position('v_customer_fee := v_customer_fee_raw::NUMERIC(12, 2)' IN v_src) = 0
       OR position('v_open_window_minutes := v_open_window_numeric::INT' IN v_src) = 0
       OR position('INSERT INTO public.customer_reservations' IN v_src) = 0
       OR position('private.published_job_has_eligible_craftsperson' IN v_src) = 0
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: publish radius removal or financial preservation check failed';
    END IF;

    SELECT pg_catalog.pg_get_functiondef('private.guard_craftsman_client_update()'::pg_catalog.regprocedure)
    INTO v_src;
    IF position('NEW.custom_match_radius_meters IS DISTINCT FROM OLD.custom_match_radius_meters' IN v_src) = 0
       OR position('Correction SAVE cannot change specialty, availability, provider radius, or review_round' IN v_src) = 0
       OR position('Approved craftsmen may only change availability, base location, and provider radius' IN v_src) = 0
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: client correction/approved-profile radius guard is incorrect';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = 'public.craftsman_profiles'::regclass
          AND t.tgname = 'trg_audit_craftsman_radius_change'
          AND NOT t.tgisinternal
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: radius audit trigger is missing';
    END IF;

    SELECT pg_catalog.pg_get_functiondef('private.audit_craftsman_radius_change()'::pg_catalog.regprocedure)
    INTO v_src;
    IF position('CRAFTSMAN_RADIUS_CHANGED' IN v_src) = 0
       OR position('radius_before_meters' IN v_src) = 0
       OR position('radius_after_meters' IN v_src) = 0
       OR position('actor_source' IN v_src) = 0
       OR position('NEW_MATCHES_ONLY' IN v_src) = 0
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: radius audit contract is incomplete';
    END IF;

    -- Security posture must survive reconstruction, not just content-marker
    -- preservation. Assert catalog state directly rather than parsing source text.
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.oid IN (
            'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'::regprocedure,
            'private.accept_job_match_core(uuid,text)'::regprocedure,
            'public.publish_job_with_reservation(uuid,text)'::regprocedure
        )
          AND (
              p.prosecdef IS DISTINCT FROM TRUE
              OR NOT EXISTS (
                  SELECT 1
                  FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg
                  WHERE cfg IN ('search_path=', 'search_path=""')
              )
          )
    ) THEN
        RAISE EXCEPTION
            'SELF_CHECK_FAILED: reconstructed function lost SECURITY DEFINER or pinned empty search_path';
    END IF;

    -- Existing client/admin policy boundaries are preserved; CREATE OR REPLACE
    -- did not grant new table permissions or change profile policy definitions.
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'craftsman_profiles'
          AND policyname = 'craftsman_profiles_update_own'
          AND cmd = 'UPDATE'
    ) OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'craftsman_profiles'
          AND policyname = 'craftsman_profiles_select_private'
          AND cmd = 'SELECT'
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: existing craftsman profile policy boundary is missing';
    END IF;

    -- The legacy setting row remains for compatibility, but the obsolete global
    -- radius value must no longer be exposed through the authenticated read policy.
    SELECT description
    INTO v_src
    FROM public.platform_settings
    WHERE key = 'match_radius_meters';

    IF v_src IS NULL THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: legacy match_radius_meters setting row unexpectedly missing';
    END IF;

    IF v_src IS DISTINCT FROM 'Legacy global radius — NO LONGER USED. Provider radius is stored on craftsman_profiles.custom_match_radius_meters.'
    THEN
        RAISE EXCEPTION
            'SELF_CHECK_FAILED: legacy radius row description is incorrect: %',
            v_src;
    END IF;

    SELECT pg_catalog.pg_get_expr(pol.polqual, pol.polrelid)
    INTO v_src
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class cls
      ON cls.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace nsp
      ON nsp.oid = cls.relnamespace
    WHERE nsp.nspname = 'public'
      AND cls.relname = 'platform_settings'
      AND pol.polname = 'platform_settings_read';

    SELECT COALESCE(
               pg_catalog.array_agg(m[1] ORDER BY m[1]),
               ARRAY[]::text[]
           )
    INTO v_policy_keys
    FROM pg_catalog.regexp_matches(
        COALESCE(v_src, ''),
        $re$'([^']+)'$re$,
        'g'
    ) AS m;

    IF v_src IS NULL
       OR position('match_radius_meters' IN v_src) > 0
       OR v_policy_keys IS DISTINCT FROM ARRAY[
            'chat_message_max_length',
            'chat_rate_limit_count',
            'chat_rate_limit_window_seconds',
            'communication_window_hours',
            'job_open_window_minutes',
            'match_fee_craftsman_egp',
            'match_fee_customer_egp',
            'min_top_up_egp'
       ]::text[]
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: obsolete global radius remains client-readable or platform policy drifted';
    END IF;

    -- Residual-reader sweep: after all replacements, no live function, view,
    -- materialized view, or policy may still reference the obsolete global
    -- radius. The legacy row itself is intentionally retained.
    SELECT count(*)
    INTO v_count
    FROM (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.prosrc ILIKE '%''match_radius_meters''%'

        UNION ALL

        SELECT 1
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm')
          AND pg_catalog.pg_get_viewdef(c.oid, true) ILIKE '%''match_radius_meters''%'

        UNION ALL

        SELECT 1
        FROM pg_catalog.pg_policy pol
        WHERE COALESCE(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '') ILIKE '%''match_radius_meters''%'
           OR COALESCE(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') ILIKE '%''match_radius_meters''%'
    ) AS residual_readers;

    IF v_count <> 0 THEN
        RAISE EXCEPTION
            'SELF_CHECK_FAILED: obsolete match_radius_meters still has % live function/view/policy reference(s)',
            v_count;
    END IF;

    RAISE NOTICE 'CUSTOM PROVIDER RADIUS v1.0.8 SELF-CHECK PASSED';
END;
$self_check$;
COMMIT;
-- ============================================================================
-- 10. LAB VERIFICATION GATES
-- ============================================================================
-- 1) Clean representative starting state; migration must pass all source
--    fingerprint gates before touching any sensitive function.
-- 2) 299.99 and 5000.01 are rejected; 300.00 and 5000.00 are accepted.
-- 3) Existing craftsmen receive 5000.00 exactly.
-- 4) Approved radius change succeeds and produces exactly one
--    CRAFTSMAN_RADIUS_CHANGED audit record.
-- 5) Correction SAVE and RESUBMIT attempts to change radius are rejected.
-- 6) DRAFT craftsmen remain able to edit radius within the server bounds.
-- 7) Broadcast/discovery and Accept use the same provider-owned radius.
-- 8) Changing a provider radius changes NEW eligibility only; historical
--    Matches remain unchanged.
-- 9) Publish still computes customer fee, craftsman fee, reservation amount,
--    open window, expiry, wallet availability, promotion coverage, and all
--    existing idempotency/audit behavior.
-- 10) Malformed customer-fee/window/craftsman-fee settings still produce the
--     established CONFIG_ERROR path instead of silently proceeding.
-- 11) Canonical publish eligibility wrapper continues delegating to
--     get_broadcast_eligible_craftsmen; no independent radius source exists.
-- 12) Existing service_role/public/authenticated function ACLs are not
--     rewritten by this migration; CREATE OR REPLACE preserves existing ACLs.
--     The three sensitive reconstructed functions also retain SECURITY DEFINER
--     and the pinned empty search_path; the migration self-check asserts the
--     catalog values directly.
-- 13) Historical Match rows and monetary snapshots remain unchanged after
--     radius edits.
-- 14) Concurrency/visibility test for provider-radius update versus Accept:
--     a) Establish a baseline provider radius of 5000.00 and a job at a known
--        distance between 300m and 5000m (for example 4500m).
--     b) COMMIT a radius change to 300.00. Any NEW Accept whose effective
--        decision point occurs after that commit MUST reject the job as out of
--        radius. This is the hard post-commit correctness assertion.
--     c) Separately overlap an Accept with a radius change that has not yet
--        committed. Record the ordering of the Accept's effective decision
--        point relative to the radius transaction commit and the radius value
--        observed by the Accept. An old or new radius may be observed during
--        an overlap only when that observation is explainable by one coherent
--        ordering; mixed/contradictory reads or a post-commit stale decision are
--        defects.
--     d) Do not add a profile row lock to Accept solely because an overlapping
--        pre-commit transaction observes the old committed radius. Add locking
--        only if the Lab demonstrates a stale post-commit decision or another
--        actual integrity/contract violation.
-- 15) Discovery dependency gate passes: get_broadcast_job_cards() remains the
--     exact Production-verified canonical delegation source and
--     public.broadcast_jobs remains bound to that wrapper.
-- 16) Wrapper semantic verification passes with formatting/comment variation
--     tolerated, while all four canonical arguments remain exact.
-- 17) Correction workflow dependency exists and the radius-aware guard carries
--     forward across the CREATE OR REPLACE boundary; any future replacement of
--     the protected guard must preserve the same invariant.
-- 18) Authenticated platform_settings_read no longer exposes the obsolete
--     match_radius_meters key, while the legacy row itself remains present.
-- 19) Residual-reader sweep after migration: search pg_proc, views/materialized
--     views, and pg_policy expressions for the quoted SQL literal
--     'match_radius_meters'. Expected result: zero live references to the obsolete
--     global-radius setting key. The new identifier custom_match_radius_meters
--     is intentionally not matched by this literal sweep. The legacy
--     platform_settings row may remain as table data and is intentionally excluded.
--     The migration self-check performs the same fail-closed literal sweep automatically.

-- 20) Legacy platform_settings.match_radius_meters row:
--     remains present;
--     description equals exactly:
--     'Legacy global radius — NO LONGER USED. Provider radius is stored on
--      craftsman_profiles.custom_match_radius_meters.'
--     and the key is no longer exposed through platform_settings_read.