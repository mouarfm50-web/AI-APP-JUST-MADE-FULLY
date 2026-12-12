-- ============================================================================
-- CRAFTSMEN MARKETPLACE — ADMIN KYC REVIEW LIFECYCLE
-- MIGRATION Version: 3.15.8
-- Date: 2026-10-02
--
-- PURPOSE
--   Make Admin KYC decisions a canonical server-side operation while preserving
--   the existing authenticated Admin write capability for non-KYC profile fields.
--   KYC-controlled fields are fenced by a dedicated Admin-only write-fence trigger;
--   the existing craftsman client guard is left unchanged. The canonical RPC may
--   change controlled fields through an internal transaction-scoped context.
--
-- CONTRACT
--   APPROVE            : PENDING_REVIEW -> APPROVED
--   REJECT             : PENDING_REVIEW -> REJECTED (reason required)
--   REQUEST_CORRECTION : PENDING_REVIEW -> PENDING_REVIEW + one PENDING task
--                        (field -> reason JSON object; per-field reasons are
--                         the canonical correction explanation). Replay checks
--                         the original KYC_CORRECTION_REQUESTED audit for the
--                         task rather than using mutable current state as the
--                         operation identity.
--   SET_DELAY_REASON   : remains PENDING_REVIEW; delay reason may be set/cleared
--   SUSPEND            : APPROVED -> SUSPENDED (reason required)
--   REACTIVATE         : NOT IMPLEMENTED — exact state transition is not
--                        sufficiently defined by the current product contract.
--
-- SECURITY BOUNDARY
--   * Only authenticated callers with private.auth_is_admin() may execute the
--     canonical review RPC.
--   * Admins retain SELECT access to craftsman profiles/review tasks.
--   * Existing Admin UPDATE access on craftsman_profiles is preserved. A dedicated
--     Admin write-fence trigger rejects direct authenticated Admin changes to
--     KYC-controlled fields unless the internal KYC RPC context is active for
--     the same backend, actor, and craftsman. The pre-existing client guard is
--     not rewritten by this migration.
--   * Direct authenticated DML on craftsman_review_tasks is removed. The RPC
--     owns task creation/resolution.
--   * service_role / trusted SQL contexts with auth.uid() IS NULL remain trusted
--     server paths and intentionally bypass the authenticated-admin fence. This
--     is an existing trust-boundary behavior, not an authenticated client path.
--
-- NOT IN THIS MIGRATION
--   * Craftsman correction editing/resubmission RPC. The current source does
--     not define a field-level correction data contract beyond fields_to_correct
--     JSONB, so inventing the client-side mutation contract here would be an
--     unjustified coupling. This remains the next dependent work unit.
--   * UI / Admin Dashboard implementation.
--   * No new idempotency-operation table; KYC replays use the persisted state +
--     original correction audit record as the semantic operation identity.
--   * The existing private.guard_craftsman_client_update() body is intentionally
--     not replaced here; its client-side state machine remains source-of-truth.
--   * REACTIVATE implementation; the product contract does not yet define the
--     exact target state/field semantics for SUSPENDED reactivation.
--   * Rejection correction-item storage; the current schema has no separate
--     canonical field/task contract proving where per-item rejection guidance
--     belongs, so this migration keeps REJECT scoped to the documented
--     mandatory rejection reason.
--   * Production execution.
--
-- DEVELOPMENT / VERIFICATION
--   Developed and behaviorally/structurally verified in the local Docker Lab
--   database makers_lab.
--
-- PRODUCTION APPLICATION
--   Production execution is a separate founder-executed deployment gate after
--   local Lab verification. This file is the production-bound migration
--   artifact; the comments below record the completed Lab evidence.
--
-- ============================================================================

BEGIN;
-- ============================================================================
-- 0. PREFLIGHT
-- ============================================================================
DO $preflight$
BEGIN
    IF pg_catalog.to_regnamespace('private') IS NULL THEN
        RAISE EXCEPTION
            'SCHEMA_ERROR: private schema is missing';
    END IF;

    IF pg_catalog.to_regclass('public.craftsman_profiles') IS NULL
       OR pg_catalog.to_regclass('public.craftsman_review_tasks') IS NULL
       OR pg_catalog.to_regclass('public.audit_logs') IS NULL
    THEN
        RAISE EXCEPTION
            'SCHEMA_ERROR: required KYC/admin tables are missing';
    END IF;

    IF pg_catalog.to_regprocedure('private.auth_is_admin()') IS NULL THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: private.auth_is_admin() is missing';
    END IF;

    IF pg_catalog.to_regprocedure('private.guard_craftsman_client_update()') IS NULL THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: private.guard_craftsman_client_update() is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'craftsman_profiles'
          AND tg.tgname = 'trg_craftsman_profiles_client_update_guard'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: trg_craftsman_profiles_client_update_guard is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'craftsman_review_tasks'
          AND tg.tgname = 'trg_review_tasks_flow'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: trg_review_tasks_flow is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'craftsman_review_tasks'
          AND tg.tgname = 'notify_review_task_after_insert'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: notify_review_task_after_insert is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'audit_logs'
          AND tg.tgname = 'trg_audit_logs_immutable'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: trg_audit_logs_immutable is missing; correction replay identity would not be trustworthy';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_enum e
        JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typname = 'kyc_status'
          AND e.enumlabel = 'APPROVED'
    ) THEN
        RAISE EXCEPTION
            'TYPE_ERROR: public.kyc_status is missing APPROVED';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_enum e
        JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typname = 'kyc_status'
          AND e.enumlabel = 'SUSPENDED'
    ) THEN
        RAISE EXCEPTION
            'TYPE_ERROR: public.kyc_status is missing SUSPENDED';
    END IF;

    IF pg_catalog.to_regprocedure(
        'public.admin_review_craftsman_kyc(uuid,text,text,jsonb,text)'
    ) IS NOT NULL THEN
        RAISE EXCEPTION
            'MIGRATION_STATE_ERROR: admin_review_craftsman_kyc(uuid,text,text,jsonb,text) already exists';
    END IF;

    IF pg_catalog.to_regclass('private.admin_kyc_write_contexts') IS NOT NULL THEN
        RAISE EXCEPTION
            'MIGRATION_STATE_ERROR: private.admin_kyc_write_contexts already exists';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'craftsman_review_tasks'
          AND indexname = 'uq_review_tasks_pending'
    ) THEN
        RAISE EXCEPTION
            'INDEX_ERROR: uq_review_tasks_pending is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_enum e
        JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typname = 'review_task_status'
          AND e.enumlabel = 'PENDING'
    )
    OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_enum e
        JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typname = 'review_task_status'
          AND e.enumlabel = 'RESOLVED'
    ) THEN
        RAISE EXCEPTION
            'TYPE_ERROR: review_task_status must contain PENDING and RESOLVED';
    END IF;
END;
$preflight$;
-- ============================================================================
-- 1. PRESERVE EXISTING ADMIN PROFILE POLICY + ADD A DEDICATED KYC WRITE FENCE
-- ============================================================================
-- The existing Admin UPDATE policy is intentionally left untouched. We do not
-- reconstruct or replace the existing client guard; its client-side onboarding
-- and state-transition behavior remains the source-of-truth.
DO $verify_admin_policy$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_policies pol
        WHERE pol.schemaname = 'public'
          AND pol.tablename = 'craftsman_profiles'
          AND pol.policyname = 'craftsman_profiles_update_own'
          AND pol.cmd = 'UPDATE'
          AND 'authenticated' = ANY (pol.roles)
          AND position('auth_is_admin' IN COALESCE(pol.qual, '')) > 0
          AND position('auth_is_admin' IN COALESCE(pol.with_check, '')) > 0
    ) THEN
        RAISE EXCEPTION
            'POLICY_ERROR: existing Admin craftsman_profiles UPDATE capability is missing or no longer includes auth_is_admin()';
    END IF;
END;
$verify_admin_policy$;
-- Short-lived, transaction-scoped capability used only by the canonical Admin
-- KYC RPC. It is empty after normal setup and is automatically removed on
-- transaction rollback. Both the RPC and fence trigger functions are owned by
-- the trusted migration execution role, so no authenticated table privilege is
-- required.
CREATE TABLE private.admin_kyc_write_contexts (
    backend_pid   integer NOT NULL,
    actor_id      uuid NOT NULL,
    craftsman_id  uuid NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT admin_kyc_write_contexts_pkey
        PRIMARY KEY (backend_pid, craftsman_id)
);
REVOKE ALL ON TABLE private.admin_kyc_write_contexts
FROM PUBLIC, anon, authenticated, service_role;
-- Dedicated Admin KYC fence. The existing client guard remains unchanged and
-- continues to own the client-side transition matrix. This fence is only the
-- new authenticated-Admin boundary for KYC-controlled columns.
CREATE FUNCTION private.enforce_admin_kyc_write_fence()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $fence$
BEGIN
    -- Trusted server contexts (for example service_role / SQL editor) remain
    -- outside the authenticated-admin fence by design.
    IF auth.uid() IS NULL THEN
        RETURN NEW;
    END IF;

    IF private.auth_is_admin() THEN
        -- Identity and creation timestamp are immutable regardless of the
        -- controlled KYC write context.
        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
            RAISE EXCEPTION
                'Craftsman identity and creation timestamp are immutable';
        END IF;

        -- KYC-controlled fields are writable by the canonical Admin KYC RPC
        -- only. Non-KYC Admin maintenance remains available through the
        -- existing Admin UPDATE policy.
        IF NEW.kyc_status IS DISTINCT FROM OLD.kyc_status
           OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
           OR NEW.suspension_reason IS DISTINCT FROM OLD.suspension_reason
           OR NEW.delay_reason IS DISTINCT FROM OLD.delay_reason
           OR NEW.review_round IS DISTINCT FROM OLD.review_round THEN
            IF NOT EXISTS (
                SELECT 1
                FROM private.admin_kyc_write_contexts c
                WHERE c.backend_pid = pg_catalog.pg_backend_pid()
                  AND c.actor_id = auth.uid()
                  AND c.craftsman_id = OLD.id
            ) THEN
                RAISE EXCEPTION
                    'Admin KYC-controlled fields require the canonical Admin KYC review operation';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$fence$;
CREATE TRIGGER trg_admin_kyc_write_fence
BEFORE UPDATE ON public.craftsman_profiles
FOR EACH ROW
EXECUTE FUNCTION private.enforce_admin_kyc_write_fence();
-- Authenticated Admins may not mutate review tasks directly; review-task SELECT
-- remains available through the existing review_tasks_select policy.
DROP POLICY IF EXISTS review_tasks_admin_all
ON public.craftsman_review_tasks;
-- ============================================================================
-- 2. CANONICAL ADMIN KYC REVIEW OPERATION
-- ============================================================================
CREATE FUNCTION public.admin_review_craftsman_kyc(
    p_craftsman_id       uuid,
    p_action              text,
    p_reason              text DEFAULT NULL,
    p_fields_to_correct   jsonb DEFAULT NULL,
    p_delay_reason        text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_actor_id           uuid := auth.uid();
    v_action             text := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_action, '')));
    v_status_before      public.kyc_status;
    v_status_after       public.kyc_status;
    v_review_round       integer;
    v_task_id            uuid;
    v_existing_task      public.craftsman_review_tasks%ROWTYPE;
    v_old_delay_reason   text;
    v_old_rejection_reason text;
    v_old_suspension_reason text;
    v_old_is_available  boolean;
    v_original_correction_count integer;
    v_original_correction_payload jsonb;
    v_original_fields_to_correct jsonb;
    v_original_delay_reason_provided boolean;
    v_original_delay_reason_requested text;
    v_requested_delay_reason          text;
BEGIN
    -- Bound UI/admin lock waits. The function is intentionally short and locks
    -- one craftsman row before touching the dependent review task.
    PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
    PERFORM pg_catalog.set_config('statement_timeout', '15s', true);

    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION
            'AUTH_REQUIRED: Admin KYC review requires authentication';
    END IF;

    IF NOT private.auth_is_admin() THEN
        RAISE EXCEPTION
            'FORBIDDEN: Admin KYC review requires admin role';
    END IF;

    IF p_craftsman_id IS NULL THEN
        RAISE EXCEPTION
            'INVALID_CRAFTSMAN_ID: Craftsman id must not be null';
    END IF;

    IF v_action NOT IN (
        'APPROVE',
        'REJECT',
        'REQUEST_CORRECTION',
        'SET_DELAY_REASON',
        'SUSPEND'
    ) THEN
        RAISE EXCEPTION
            'INVALID_ACTION: Unsupported KYC admin action %',
            v_action;
    END IF;

    IF p_reason IS NOT NULL
       AND pg_catalog.btrim(p_reason) = '' THEN
        RAISE EXCEPTION
            'INVALID_REASON: Reason must not be blank';
    END IF;

    IF p_delay_reason IS NOT NULL
       AND pg_catalog.btrim(p_delay_reason) = '' THEN
        RAISE EXCEPTION
            'INVALID_DELAY_REASON: Delay reason must not be blank';
    END IF;

    IF v_action = 'APPROVE'
       AND (p_reason IS NOT NULL OR p_fields_to_correct IS NOT NULL OR p_delay_reason IS NOT NULL) THEN
        RAISE EXCEPTION
            'INVALID_ARGUMENT_COMBINATION: APPROVE accepts no reason, correction fields, or delay reason';
    END IF;

    IF v_action = 'REJECT'
       AND (p_fields_to_correct IS NOT NULL OR p_delay_reason IS NOT NULL) THEN
        RAISE EXCEPTION
            'INVALID_ARGUMENT_COMBINATION: REJECT accepts only the mandatory decision reason';
    END IF;

    IF v_action = 'REQUEST_CORRECTION'
       AND p_reason IS NOT NULL THEN
        RAISE EXCEPTION
            'INVALID_ARGUMENT_COMBINATION: REQUEST_CORRECTION uses per-field correction reasons; general reason is not part of the canonical task contract';
    END IF;

    IF v_action = 'SET_DELAY_REASON'
       AND (p_reason IS NOT NULL OR p_fields_to_correct IS NOT NULL) THEN
        RAISE EXCEPTION
            'INVALID_ARGUMENT_COMBINATION: SET_DELAY_REASON accepts only p_delay_reason';
    END IF;

    IF v_action = 'SUSPEND'
       AND (p_fields_to_correct IS NOT NULL OR p_delay_reason IS NOT NULL) THEN
        RAISE EXCEPTION
            'INVALID_ARGUMENT_COMBINATION: SUSPEND accepts only the mandatory decision reason';
    END IF;

    -- Normalize once so persistence, audit, and replay comparison use the same
    -- value and cannot drift apart.
    v_requested_delay_reason :=
        NULLIF(pg_catalog.btrim(COALESCE(p_delay_reason, '')), '');

    -- Lock the craftsman row first. This is the serialization point for all
    -- Admin KYC decisions against this craftsman.
    SELECT
        cp.kyc_status,
        cp.review_round,
        cp.delay_reason,
        cp.rejection_reason,
        cp.suspension_reason,
        cp.is_available
    INTO
        v_status_before,
        v_review_round,
        v_old_delay_reason,
        v_old_rejection_reason,
        v_old_suspension_reason,
        v_old_is_available
    FROM public.craftsman_profiles cp
    WHERE cp.id = p_craftsman_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'CRAFTSMAN_NOT_FOUND: Craftsman % does not exist',
            p_craftsman_id;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = p_craftsman_id
          AND p.role = 'craftsman'
    ) THEN
        RAISE EXCEPTION
            'INVALID_TARGET_ROLE: Target profile is not a craftsman';
    END IF;

    -- ------------------------------------------------------------------------
    -- APPROVE
    -- ------------------------------------------------------------------------
    IF v_action = 'APPROVE' THEN
        IF v_status_before = 'APPROVED' THEN
            RETURN pg_catalog.jsonb_build_object(
                'result', 'ok',
                'action', v_action,
                'craftsman_id', p_craftsman_id,
                'status_before', v_status_before,
                'status_after', v_status_before,
                'review_round', v_review_round,
                'idempotent_replay', true
            );
        END IF;

        IF v_status_before <> 'PENDING_REVIEW' THEN
            RAISE EXCEPTION
                'INVALID_KYC_STATE: APPROVE requires PENDING_REVIEW (current=%)',
                v_status_before;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public.craftsman_profiles cp
            WHERE cp.id = p_craftsman_id
              AND (
                    cp.base_location IS NULL
                 OR cp.national_id_front_url IS NULL
                 OR cp.national_id_back_url IS NULL
              )
        ) THEN
            RAISE EXCEPTION
                'KYC_NOT_READY: APPROVE requires base location and both identity-document sides';
        END IF;

        INSERT INTO private.admin_kyc_write_contexts (backend_pid, actor_id, craftsman_id)
        VALUES (pg_catalog.pg_backend_pid(), v_actor_id, p_craftsman_id);

        UPDATE public.craftsman_profiles
        SET
            kyc_status = 'APPROVED',
            rejection_reason = NULL,
            suspension_reason = NULL,
            delay_reason = NULL,
            is_available = false
        WHERE id = p_craftsman_id;

        DELETE FROM private.admin_kyc_write_contexts
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND actor_id = v_actor_id
          AND craftsman_id = p_craftsman_id;

        v_status_after := 'APPROVED';

        SELECT id
        INTO v_task_id
        FROM public.craftsman_review_tasks
        WHERE craftsman_id = p_craftsman_id
          AND status = 'PENDING'
        FOR UPDATE;

        IF v_task_id IS NOT NULL THEN
            UPDATE public.craftsman_review_tasks
            SET
                status = 'RESOLVED',
                resolved_at = pg_catalog.now(),
                resolved_by = v_actor_id
            WHERE id = v_task_id
              AND status = 'PENDING';
        END IF;

        INSERT INTO public.audit_logs (
            actor_id,
            action,
            entity_type,
            entity_id,
            reason,
            payload
        ) VALUES (
            v_actor_id,
            'KYC_REVIEW_APPROVED',
            'craftsman',
            p_craftsman_id,
            NULL,
            pg_catalog.jsonb_build_object(
                'status_before', v_status_before,
                'status_after', v_status_after,
                'review_round', v_review_round,
                'delay_reason_before', v_old_delay_reason,
                'delay_reason_after', NULL,
                'rejection_reason_before', v_old_rejection_reason,
                'rejection_reason_after', NULL,
                'suspension_reason_before', v_old_suspension_reason,
                'suspension_reason_after', NULL,
                'is_available_before', v_old_is_available,
                'is_available_after', false,
                'resolved_review_task_id', v_task_id
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'result', 'ok',
            'action', v_action,
            'craftsman_id', p_craftsman_id,
            'status_before', v_status_before,
            'status_after', v_status_after,
            'review_round', v_review_round,
            'resolved_review_task_id', v_task_id,
            'idempotent_replay', false
        );
    END IF;

    -- ------------------------------------------------------------------------
    -- REJECT
    -- ------------------------------------------------------------------------
    IF v_action = 'REJECT' THEN
        IF p_reason IS NULL OR pg_catalog.btrim(p_reason) = '' THEN
            RAISE EXCEPTION
                'REASON_REQUIRED: REJECT requires a non-blank reason';
        END IF;

        IF v_status_before = 'REJECTED' THEN
            IF v_old_rejection_reason IS DISTINCT FROM pg_catalog.btrim(p_reason) THEN
                RAISE EXCEPTION
                    'IDEMPOTENCY_CONFLICT: Craftsman is already REJECTED with a different reason';
            END IF;

            RETURN pg_catalog.jsonb_build_object(
                'result', 'ok',
                'action', v_action,
                'craftsman_id', p_craftsman_id,
                'status_before', v_status_before,
                'status_after', v_status_before,
                'review_round', v_review_round,
                'idempotent_replay', true
            );
        END IF;

        IF v_status_before <> 'PENDING_REVIEW' THEN
            RAISE EXCEPTION
                'INVALID_KYC_STATE: REJECT requires PENDING_REVIEW (current=%)',
                v_status_before;
        END IF;

        INSERT INTO private.admin_kyc_write_contexts (backend_pid, actor_id, craftsman_id)
        VALUES (pg_catalog.pg_backend_pid(), v_actor_id, p_craftsman_id);

        UPDATE public.craftsman_profiles
        SET
            kyc_status = 'REJECTED',
            rejection_reason = pg_catalog.btrim(p_reason),
            suspension_reason = NULL,
            delay_reason = NULL,
            is_available = false
        WHERE id = p_craftsman_id;

        DELETE FROM private.admin_kyc_write_contexts
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND actor_id = v_actor_id
          AND craftsman_id = p_craftsman_id;

        v_status_after := 'REJECTED';

        SELECT id
        INTO v_task_id
        FROM public.craftsman_review_tasks
        WHERE craftsman_id = p_craftsman_id
          AND status = 'PENDING'
        FOR UPDATE;

        IF v_task_id IS NOT NULL THEN
            UPDATE public.craftsman_review_tasks
            SET
                status = 'RESOLVED',
                resolved_at = pg_catalog.now(),
                resolved_by = v_actor_id
            WHERE id = v_task_id
              AND status = 'PENDING';
        END IF;

        INSERT INTO public.audit_logs (
            actor_id,
            action,
            entity_type,
            entity_id,
            reason,
            payload
        ) VALUES (
            v_actor_id,
            'KYC_REVIEW_REJECTED',
            'craftsman',
            p_craftsman_id,
            pg_catalog.btrim(p_reason),
            pg_catalog.jsonb_build_object(
                'status_before', v_status_before,
                'status_after', v_status_after,
                'review_round', v_review_round,
                'delay_reason_before', v_old_delay_reason,
                'delay_reason_after', NULL,
                'rejection_reason_before', v_old_rejection_reason,
                'rejection_reason_after', pg_catalog.btrim(p_reason),
                'suspension_reason_before', v_old_suspension_reason,
                'suspension_reason_after', NULL,
                'is_available_before', v_old_is_available,
                'is_available_after', false,
                'resolved_review_task_id', v_task_id
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'result', 'ok',
            'action', v_action,
            'craftsman_id', p_craftsman_id,
            'status_before', v_status_before,
            'status_after', v_status_after,
            'review_round', v_review_round,
            'resolved_review_task_id', v_task_id,
            'idempotent_replay', false
        );
    END IF;

    -- ------------------------------------------------------------------------
    -- REQUEST CORRECTION
    -- Technical task contract chosen for this operation:
    --   { "field_name": "reason for correction" }
    -- ------------------------------------------------------------------------
    IF v_action = 'REQUEST_CORRECTION' THEN
        IF v_status_before <> 'PENDING_REVIEW' THEN
            RAISE EXCEPTION
                'INVALID_KYC_STATE: REQUEST_CORRECTION requires PENDING_REVIEW (current=%)',
                v_status_before;
        END IF;

        IF p_fields_to_correct IS NULL
           OR pg_catalog.jsonb_typeof(p_fields_to_correct) <> 'object'
           OR NOT EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_object_keys(p_fields_to_correct)
           ) THEN
            RAISE EXCEPTION
                'FIELDS_REQUIRED: REQUEST_CORRECTION requires a non-empty JSON object of field-to-reason entries';
        END IF;

        IF EXISTS (
            SELECT 1
            FROM pg_catalog.jsonb_each(p_fields_to_correct) e
            WHERE pg_catalog.btrim(e.key) = ''
               OR pg_catalog.jsonb_typeof(e.value) <> 'string'
               OR pg_catalog.btrim(e.value #>> '{}') = ''
        ) THEN
            RAISE EXCEPTION
                'INVALID_FIELDS: Each correction field key and reason must be non-blank, and each reason must be a string';
        END IF;

        SELECT *
        INTO v_existing_task
        FROM public.craftsman_review_tasks rt
        WHERE rt.craftsman_id = p_craftsman_id
          AND rt.status = 'PENDING'
        FOR UPDATE;

        IF v_existing_task.id IS NOT NULL THEN
            SELECT pg_catalog.count(*)::integer
            INTO v_original_correction_count
            FROM public.audit_logs al
            WHERE al.entity_type = 'craftsman'
              AND al.entity_id = p_craftsman_id
              AND al.action = 'KYC_CORRECTION_REQUESTED'
              AND al.payload ->> 'review_task_id' = v_existing_task.id::text;

            IF v_original_correction_count > 1 THEN
                RAISE EXCEPTION
                    'INTERNAL_AUDIT_STATE_ERROR: Multiple original correction audits exist for pending task %',
                    v_existing_task.id;
            ELSIF v_original_correction_count = 1 THEN
                SELECT al.payload
                INTO v_original_correction_payload
                FROM public.audit_logs al
                WHERE al.entity_type = 'craftsman'
                  AND al.entity_id = p_craftsman_id
                  AND al.action = 'KYC_CORRECTION_REQUESTED'
                  AND al.payload ->> 'review_task_id' = v_existing_task.id::text
                ORDER BY al.created_at ASC, al.id ASC
                LIMIT 1;

                IF v_original_correction_payload IS NULL THEN
                    RAISE EXCEPTION
                        'INTERNAL_AUDIT_STATE_ERROR: Original correction audit payload is missing for pending task %',
                        v_existing_task.id;
                END IF;

                v_original_fields_to_correct :=
                    v_original_correction_payload -> 'fields_to_correct';
                v_original_delay_reason_provided :=
                    COALESCE(
                        (v_original_correction_payload ->> 'delay_reason_provided')::boolean,
                        false
                    );
                v_original_delay_reason_requested :=
                    NULLIF(
                        pg_catalog.btrim(
                            v_original_correction_payload ->> 'delay_reason_requested'
                        ),
                        ''
                    );

                IF v_original_fields_to_correct IS DISTINCT FROM p_fields_to_correct
                   OR v_original_delay_reason_provided IS DISTINCT FROM (p_delay_reason IS NOT NULL)
                   OR v_original_delay_reason_requested IS DISTINCT FROM v_requested_delay_reason THEN
                    RAISE EXCEPTION
                        'IDEMPOTENCY_CONFLICT: A different pending correction request already exists';
                END IF;
            ELSE
                -- Legacy compatibility: a pre-RPC pending task may have no
                -- KYC_CORRECTION_REQUESTED audit. Do not lock the Admin out.
                -- The task payload is the only reliable legacy identity available.
                v_original_fields_to_correct := v_existing_task.fields_to_correct;
                v_original_delay_reason_provided := false;
                v_original_delay_reason_requested := NULL;

                IF p_delay_reason IS NOT NULL THEN
                    RAISE EXCEPTION
                        'IDEMPOTENCY_CONFLICT: Existing legacy pending correction task has no persisted original delay-reason contract';
                END IF;

                IF v_original_fields_to_correct IS DISTINCT FROM p_fields_to_correct THEN
                    RAISE EXCEPTION
                        'IDEMPOTENCY_CONFLICT: A different pending correction request already exists';
                END IF;
            END IF;

            RETURN pg_catalog.jsonb_build_object(
                'result', 'ok',
                'action', v_action,
                'craftsman_id', p_craftsman_id,
                'status', v_status_before,
                'review_round', v_review_round,
                'review_task_id', v_existing_task.id,
                'idempotent_replay', true
            );
        END IF;

        INSERT INTO public.craftsman_review_tasks (
            craftsman_id,
            review_round,
            fields_to_correct,
            status
        ) VALUES (
            p_craftsman_id,
            v_review_round,
            p_fields_to_correct,
            'PENDING'
        )
        RETURNING id INTO v_task_id;

        IF p_delay_reason IS NOT NULL THEN
            INSERT INTO private.admin_kyc_write_contexts (backend_pid, actor_id, craftsman_id)
            VALUES (pg_catalog.pg_backend_pid(), v_actor_id, p_craftsman_id);

            UPDATE public.craftsman_profiles
            SET delay_reason = v_requested_delay_reason
            WHERE id = p_craftsman_id;

            DELETE FROM private.admin_kyc_write_contexts
            WHERE backend_pid = pg_catalog.pg_backend_pid()
              AND actor_id = v_actor_id
              AND craftsman_id = p_craftsman_id;
        END IF;

        INSERT INTO public.audit_logs (
            actor_id,
            action,
            entity_type,
            entity_id,
            reason,
            payload
        ) VALUES (
            v_actor_id,
            'KYC_CORRECTION_REQUESTED',
            'craftsman',
            p_craftsman_id,
            NULL,
            pg_catalog.jsonb_build_object(
                'status_before', v_status_before,
                'status_after', v_status_before,
                'review_round', v_review_round,
                'review_task_id', v_task_id,
                'fields_to_correct', p_fields_to_correct,
                'delay_reason_provided', (p_delay_reason IS NOT NULL),
                'delay_reason_requested', v_requested_delay_reason,
                'delay_reason_before', v_old_delay_reason,
                'delay_reason_after', CASE
                    WHEN p_delay_reason IS NULL THEN v_old_delay_reason
                    ELSE v_requested_delay_reason
                END
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'result', 'ok',
            'action', v_action,
            'craftsman_id', p_craftsman_id,
            'status', v_status_before,
            'review_round', v_review_round,
            'review_task_id', v_task_id,
            'idempotent_replay', false
        );
    END IF;

    -- ------------------------------------------------------------------------
    -- SET DELAY REASON
    -- ------------------------------------------------------------------------
    IF v_action = 'SET_DELAY_REASON' THEN
        IF v_status_before <> 'PENDING_REVIEW' THEN
            RAISE EXCEPTION
                'INVALID_KYC_STATE: SET_DELAY_REASON requires PENDING_REVIEW (current=%)',
                v_status_before;
        END IF;

        IF v_old_delay_reason IS NOT DISTINCT FROM v_requested_delay_reason THEN
            RETURN pg_catalog.jsonb_build_object(
                'result', 'ok',
                'action', v_action,
                'craftsman_id', p_craftsman_id,
                'status', v_status_before,
                'review_round', v_review_round,
                'delay_reason', v_old_delay_reason,
                'idempotent_replay', true
            );
        END IF;

        INSERT INTO private.admin_kyc_write_contexts (backend_pid, actor_id, craftsman_id)
        VALUES (pg_catalog.pg_backend_pid(), v_actor_id, p_craftsman_id);

        UPDATE public.craftsman_profiles
        SET delay_reason = v_requested_delay_reason
        WHERE id = p_craftsman_id;

        DELETE FROM private.admin_kyc_write_contexts
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND actor_id = v_actor_id
          AND craftsman_id = p_craftsman_id;

        INSERT INTO public.audit_logs (
            actor_id,
            action,
            entity_type,
            entity_id,
            reason,
            payload
        ) VALUES (
            v_actor_id,
            'KYC_REVIEW_DELAY_UPDATED',
            'craftsman',
            p_craftsman_id,
            NULL,
            pg_catalog.jsonb_build_object(
                'status_before', v_status_before,
                'status_after', v_status_before,
                'review_round', v_review_round,
                'delay_reason_before', v_old_delay_reason,
                'delay_reason_after', v_requested_delay_reason
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'result', 'ok',
            'action', v_action,
            'craftsman_id', p_craftsman_id,
            'status', v_status_before,
            'review_round', v_review_round,
            'delay_reason', v_requested_delay_reason,
            'idempotent_replay', false
        );
    END IF;

    -- ------------------------------------------------------------------------
    -- SUSPEND
    -- ------------------------------------------------------------------------
    IF v_action = 'SUSPEND' THEN
        IF p_reason IS NULL OR pg_catalog.btrim(p_reason) = '' THEN
            RAISE EXCEPTION
                'REASON_REQUIRED: SUSPEND requires a non-blank reason';
        END IF;

        IF v_status_before = 'SUSPENDED' THEN
            IF v_old_suspension_reason IS DISTINCT FROM pg_catalog.btrim(p_reason) THEN
                RAISE EXCEPTION
                    'IDEMPOTENCY_CONFLICT: Craftsman is already SUSPENDED with a different reason';
            END IF;

            RETURN pg_catalog.jsonb_build_object(
                'result', 'ok',
                'action', v_action,
                'craftsman_id', p_craftsman_id,
                'status_before', v_status_before,
                'status_after', v_status_before,
                'review_round', v_review_round,
                'idempotent_replay', true
            );
        END IF;

        IF v_status_before <> 'APPROVED' THEN
            RAISE EXCEPTION
                'INVALID_KYC_STATE: SUSPEND requires APPROVED (current=%)',
                v_status_before;
        END IF;

        INSERT INTO private.admin_kyc_write_contexts (backend_pid, actor_id, craftsman_id)
        VALUES (pg_catalog.pg_backend_pid(), v_actor_id, p_craftsman_id);

        UPDATE public.craftsman_profiles
        SET
            kyc_status = 'SUSPENDED',
            suspension_reason = pg_catalog.btrim(p_reason),
            rejection_reason = NULL,
            delay_reason = NULL,
            is_available = false
        WHERE id = p_craftsman_id;

        DELETE FROM private.admin_kyc_write_contexts
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND actor_id = v_actor_id
          AND craftsman_id = p_craftsman_id;

        v_status_after := 'SUSPENDED';

        INSERT INTO public.audit_logs (
            actor_id,
            action,
            entity_type,
            entity_id,
            reason,
            payload
        ) VALUES (
            v_actor_id,
            'KYC_SUSPENDED',
            'craftsman',
            p_craftsman_id,
            pg_catalog.btrim(p_reason),
            pg_catalog.jsonb_build_object(
                'status_before', v_status_before,
                'status_after', v_status_after,
                'review_round', v_review_round,
                'delay_reason_before', v_old_delay_reason,
                'delay_reason_after', NULL,
                'rejection_reason_before', v_old_rejection_reason,
                'rejection_reason_after', NULL,
                'suspension_reason_before', v_old_suspension_reason,
                'suspension_reason_after', pg_catalog.btrim(p_reason),
                'is_available_before', v_old_is_available,
                'is_available_after', false
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'result', 'ok',
            'action', v_action,
            'craftsman_id', p_craftsman_id,
            'status_before', v_status_before,
            'status_after', v_status_after,
            'review_round', v_review_round,
            'idempotent_replay', false
        );
    END IF;

    RAISE EXCEPTION
        'INTERNAL_ERROR: Unhandled KYC admin action %',
        v_action;
END;
$function$;
-- No hard-coded OWNER TO role: the new SECURITY DEFINER function is owned by
-- the trusted migration execution role in the target environment. The Lab and
-- Production migration runners must therefore use the project's trusted DB role.

REVOKE ALL ON FUNCTION public.admin_review_craftsman_kyc(
    uuid,
    text,
    text,
    jsonb,
    text
)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_review_craftsman_kyc(
    uuid,
    text,
    text,
    jsonb,
    text
)
TO authenticated;
COMMENT ON FUNCTION public.admin_review_craftsman_kyc(
    uuid,
    text,
    text,
    jsonb,
    text
)
IS 'Canonical authenticated-admin KYC review operation. Serializes decisions per craftsman, validates the locked KYC state machine, creates/resolves the single pending correction task where applicable, records audit events, fences KYC-controlled profile fields through an internal write context, and preserves the existing Admin non-KYC profile maintenance path.';
-- ============================================================================
-- 3. POST-CHANGE STRUCTURAL SELF-CHECK
-- ============================================================================
DO $verify$
DECLARE
    v_proconfig text[];
    v_secdef boolean;
    v_fence_src text;
    v_admin_policy_qual text;
    v_admin_policy_check text;
BEGIN
    IF pg_catalog.to_regclass('private.admin_kyc_write_contexts') IS NULL THEN
        RAISE EXCEPTION
            'SCHEMA_ERROR: admin KYC write context table is missing';
    END IF;

    SELECT
        p.proconfig,
        p.prosecdef
    INTO
        v_proconfig,
        v_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.admin_review_craftsman_kyc(uuid,text,text,jsonb,text)'::regprocedure;

    IF v_proconfig IS NULL OR v_secdef IS NOT TRUE THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: canonical KYC review RPC must exist as SECURITY DEFINER';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM unnest(v_proconfig) cfg
        WHERE cfg IN ('search_path=', 'search_path=""')
    ) THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: canonical KYC review RPC must pin an empty search_path (proconfig=%)',
            v_proconfig;
    END IF;

    SELECT
        pg_catalog.pg_get_expr(pol.polqual, pol.polrelid),
        pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid)
    INTO
        v_admin_policy_qual,
        v_admin_policy_check
    FROM pg_catalog.pg_policy pol
    JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'craftsman_profiles'
      AND pol.polname = 'craftsman_profiles_update_own';

    IF v_admin_policy_qual IS NULL
       OR position('auth_is_admin' IN v_admin_policy_qual) = 0
       OR position('auth.uid' IN v_admin_policy_qual) = 0
       OR v_admin_policy_check IS NULL
       OR position('auth_is_admin' IN v_admin_policy_check) = 0
       OR position('auth.uid' IN v_admin_policy_check) = 0 THEN
        RAISE EXCEPTION
            'POLICY_ERROR: existing Admin craftsman profile UPDATE capability was not preserved';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'craftsman_review_tasks'
          AND 'authenticated' = ANY (roles)
          AND cmd IN ('ALL', 'INSERT', 'UPDATE', 'DELETE')
    ) THEN
        RAISE EXCEPTION
            'POLICY_ERROR: authenticated review-task INSERT/UPDATE/DELETE/ALL policy still exists';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'craftsman_profiles'
          AND tg.tgname = 'trg_craftsman_profiles_client_update_guard'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: existing craftsman client update guard trigger is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'craftsman_profiles'
          AND tg.tgname = 'trg_admin_kyc_write_fence'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: Admin KYC write-fence trigger is missing';
    END IF;

    SELECT p.prosrc
    INTO v_fence_src
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.enforce_admin_kyc_write_fence()'::regprocedure;

    IF v_fence_src IS NULL
       OR position('admin_kyc_write_contexts' IN v_fence_src) = 0
       OR position('pg_catalog.pg_backend_pid()' IN v_fence_src) = 0
       OR position('auth.uid()' IN v_fence_src) = 0
       OR position('NEW.id IS DISTINCT FROM OLD.id' IN v_fence_src) = 0
       OR position('NEW.created_at IS DISTINCT FROM OLD.created_at' IN v_fence_src) = 0
       OR position('NEW.kyc_status IS DISTINCT FROM OLD.kyc_status' IN v_fence_src) = 0
    THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: Admin KYC write-fence source does not contain the expected identity/context guards';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.enforce_admin_kyc_write_fence()'::regprocedure
          AND p.prosecdef
    ) THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: Admin KYC write-fence must be SECURITY DEFINER';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.enforce_admin_kyc_write_fence()'::regprocedure
          AND EXISTS (
              SELECT 1
              FROM unnest(p.proconfig) AS cfg
              WHERE cfg IN ('search_path=', 'search_path=""')
          )
    ) THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: Admin KYC write-fence must pin an empty search_path';
    END IF;

    IF pg_catalog.has_table_privilege(
        'authenticated',
        'private.admin_kyc_write_contexts',
        'SELECT'
    ) OR pg_catalog.has_table_privilege(
        'authenticated',
        'private.admin_kyc_write_contexts',
        'INSERT'
    ) OR pg_catalog.has_table_privilege(
        'authenticated',
        'private.admin_kyc_write_contexts',
        'UPDATE'
    ) OR pg_catalog.has_table_privilege(
        'authenticated',
        'private.admin_kyc_write_contexts',
        'DELETE'
    ) THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: authenticated must have no access to the internal KYC write context table';
    END IF;

    IF EXISTS (SELECT 1 FROM private.admin_kyc_write_contexts) THEN
        RAISE EXCEPTION
            'STATE_ERROR: internal KYC write context table must be empty after migration setup';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'authenticated',
        'public.admin_review_craftsman_kyc(uuid,text,text,jsonb,text)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: authenticated must be able to invoke canonical KYC review RPC';
    END IF;

    IF pg_catalog.has_function_privilege(
        'anon',
        'public.admin_review_craftsman_kyc(uuid,text,text,jsonb,text)',
        'EXECUTE'
    ) OR pg_catalog.has_function_privilege(
        'service_role',
        'public.admin_review_craftsman_kyc(uuid,text,text,jsonb,text)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: anon and service_role must not execute canonical authenticated-admin KYC RPC';
    END IF;

    IF pg_catalog.to_regnamespace('private') IS NULL THEN
        RAISE EXCEPTION
            'SCHEMA_ERROR: private schema is missing after migration setup';
    END IF;

    RAISE NOTICE 'ADMIN KYC REVIEW LIFECYCLE V3.15.8 STRUCTURAL SELF-CHECK PASSED';
END;
$verify$;
COMMIT;
-- ============================================================================
-- END
-- ============================================================================


-- ============================================================================
-- LAB VERIFICATION RECORD
-- ============================================================================
-- Migration:
--   20261002010000_admin_kyc_review_lifecycle_v3_15_8.sql
--
-- Verification date:
--   2026-10-02
--
-- Environment:
--   Local Docker Lab / makers_lab
--
-- IMPORTANT:
--   This section is documentation only. No executable migration statements
--   were added or changed by this verification record.
--
-- STRUCTURAL VERIFICATION
--   Migration post-change structural self-check               PASSED
--
-- KYC / ADMIN BEHAVIORAL VERIFICATION
--   Test #1   APPROVE                                          PASSED
--   Test #2   REJECT                                           PASSED
--   Test #3   REQUEST_CORRECTION                               PASSED
--   Test #4   SET_DELAY_REASON                                 PASSED
--   Test #5   SUSPEND                                          PASSED
--   Test #6   Security Boundary                                PASSED
--   Test #7   Correction -> Approve                            PASSED
--   Test #8   Negative State Machine                           PASSED
--   Test #9   Input / Auth Validation                          PASSED
--   Test #10  APPROVE Readiness / Not Found                    PASSED
--   Test #11  Correction Idempotency / Conflict               PASSED
--   Test #12  Concurrency                                      PASSED
--
-- NOTIFICATION / PUSH BEHAVIORAL VERIFICATION
--   Test #13  Notification Integration                         PASSED
--   Test #14  Notification Client Write Boundary               PASSED
--   Test #15  Notification Primitive Security / Dedupe         PASSED
--   Test #16  Notification -> Push Seed Integration             PASSED
--   Test #17  Device Deactivation -> Outbox Reaction            PASSED
--   Test #18  Push Claim / Send / Fencing                      PASSED
--   Test #19  Push Reconciliation                              PASSED
--   Test #20  Push Failure / Retry / Terminal / Device Disable  PASSED
--   Test #21  Push Lease Recovery                              PASSED
--
-- REGRESSION VERIFICATION
--   Test #22  Admin Non-KYC Maintenance Preservation            PASSED
--
-- TEST #22 EVIDENCE BOUNDARY
--   * Executed as authenticated Admin using the verified Admin fixture.
--   * Direct UPDATE of a non-KYC craftsman profile field remained writable.
--   * KYC-controlled/state fields remained unchanged during the operation.
--   * Test transaction ended with ROLLBACK; lab data was not retained.
--
-- OVERALL LAB STATUS
--   The migration is locally VERIFIED within the exercised boundary above.
--   Verification evidence is behavioral/structural evidence from the local
--   Docker Lab, not production execution evidence.
--
-- EXPLICITLY DEFERRED / OUT OF THIS MIGRATION
--   * Craftsman correction editing / resubmission RPC
--   * REACTIVATE implementation
--   * UI / Admin Dashboard implementation
--   * Production execution
--
-- FUTURE / ADJACENT INTEGRATION OR RELIABILITY WORK
--   * Real Admin UI/caller -> canonical RPC integration
--   * Cross-path Push claim/release/reconciliation concurrency hardening
--
-- CLAIM LIMIT
--   * "Locally Verified" applies only to the evidence boundary exercised by
--     the recorded structural and behavioral checks.
--   * It does not imply that deferred, future, UI, or production boundaries
--     have been verified.
-- ============================================================================