-- ============================================================================
-- CRAFTSMEN MARKETPLACE — MIGRATION 20261002020000
-- Craftsman Correction Editing + Resubmission Workflow v1.9.1
--
-- TARGET: SUPABASE PRODUCTION (FOUNDER-EXECUTED MANUAL APPLICATION)
-- STATUS: PRODUCTION-BOUND CANDIDATE — LOCAL LAB VERIFIED; NOT YET APPLIED TO PRODUCTION
-- REVISION: v1.9.1 — self-check scope fix for enqueue signature verification
-- PRESERVED: v1.9 enqueue signature/runtime contract gate, explicit in-app-only push assertion, and SAVE replay semantics documentation
-- REVIEWED: corrected for PostgreSQL JSONB compatibility, retry-safe resubmission, persisted-value completion semantics, task-contract integrity, notification-type compatibility, geometry-safe comparisons, guard regression safety, stable structural verification, dependency privilege fencing, canonical notification replay, coordinate parsing overflow, enqueue signature integrity, push-type exclusion, and explicit cross-migration documentation
--
-- PURPOSE
--   1) Add a trusted, transaction-scoped write context for craftsman
--      correction writes while preserving the existing direct-client fences.
--   2) Add a canonical SAVE RPC for requested correction fields.
--   3) Add a canonical RESUBMIT RPC that validates completion, resolves the
--      current correction task, increments review_round, and keeps the KYC
--      application in PENDING_REVIEW.
--   4) Preserve review history through audit_logs.
--
-- CURRENT SCOPE (INTENTIONAL)
--   Supported correction fields:
--     - base_location
--     - base_location_address
--     - national_id_front_url
--     - national_id_back_url
--
--   Explicitly OUT OF SCOPE:
--     - REJECTED field-level correction contract
--     - primary_craft_id correction
--     - craftsman_services correction semantics
--     - craftsman_work_areas correction semantics
--     - KYC Storage bucket/policy implementation
--     - profile photo
--     - new draft-data table
--     - generic idempotency table
--
-- RPC INPUT REPRESENTATION
--   base_location is accepted by SAVE as:
--     { "latitude": <number>, "longitude": <number> }
--   and is persisted as the existing PostGIS Point(4326) column. This is the
--   RPC transport representation for this migration; it does not change the
--   existing database schema.
--
-- REQUIRES (HARD)
--   1) Admin KYC Review Lifecycle 3.15.8 must already be applied.
--      This migration deliberately allows authenticated Admins to pass through
--      private.guard_craftsman_client_update(); their KYC-controlled writes
--      remain fenced by private.enforce_admin_kyc_write_fence().
--   2) private.admin_kyc_write_contexts and
--      trg_admin_kyc_write_fence must exist and retain their security contract.
--   3) public.notifications.notifications_type_known must contain the current
--      established notification allow-list before KYC_RESUBMITTED is added.
--   4) private.enqueue_notification(uuid,text,text,text,text,text,jsonb) must
--      remain SECURITY DEFINER with an empty search_path and inaccessible to
--      anon/authenticated client execution. Server-role access is not constrained
--      by this migration because the existing project may use trusted server
--      role grants for internal primitives.
--
-- APPLY MECHANISM
--   This file is a SQL migration artifact intended for the project's established
--   Supabase migration workflow (`supabase db push`). It contains no psql
--   meta-commands so the same artifact can be processed by Supabase's migration
--   runner without requiring SQL-editor-specific behavior.
--
-- COMPLETION SEMANTICS (DECISION)
--   RESUBMIT validates the authoritative persisted value of every requested
--   field. A requested field counts as complete when its current canonical value
--   is valid; an actual value change is not required. This is intentionally not
--   the same as a storage/document-quality verification contract, which remains
--   outside this migration's scope. SAVE audit rows preserve the edit history.
--
-- NOTIFICATION CONTRACT
--   CORRECTION_REQUIRED = a correction task is currently required.
--   KYC_RESUBMITTED = receipt after the current correction task has been resolved
--   and the application has been returned to PENDING_REVIEW. It is an in-app
--   notification type and is intentionally not part of the critical push-type
--   allow-list.
--
-- CROSS-MIGRATION COUPLING
--   public.admin_review_craftsman_kyc() creates correction tasks. The task-field
--   trigger installed here supports only the four fields in this unit, so an
--   Admin REQUEST_CORRECTION for an unsupported field fails at task creation.
--   The Admin RPC validates the correction payload's shape/content; this migration
--   owns the executable supported-field allow-list for this workflow and does not
--   silently broaden that scope.
--
-- IMPORTANT
--   The existing REQUEST_CORRECTION operation stores field->reason in
--   craftsman_review_tasks.fields_to_correct. This migration uses that JSONB
--   object as the per-task allow-list. Unknown/unsupported requested fields
--   are rejected at task creation and again by the SAVE/RESUBMIT RPCs rather
--   than creating a task that the craftsman cannot complete.
-- ============================================================================

BEGIN;
-- ============================================================================
-- 0. PREFLIGHT — required source boundary
-- ============================================================================
DO $preflight$
DECLARE
    v_cp_rel regclass;
    v_rt_rel regclass;
    v_audit_rel regclass;
    v_notifications_rel regclass;
    v_enqueue_notification_fn regprocedure;
    v_critical_push_fn regprocedure;
    v_enqueue_arg_names text[];
    v_critical_push_types text[];
    v_save_fn regprocedure;
    v_resubmit_fn regprocedure;
    v_guard_fn regprocedure;
    v_guard_def text;
BEGIN
    v_cp_rel := pg_catalog.to_regclass('public.craftsman_profiles');
    v_rt_rel := pg_catalog.to_regclass('public.craftsman_review_tasks');
    v_audit_rel := pg_catalog.to_regclass('public.audit_logs');
    v_notifications_rel := pg_catalog.to_regclass('public.notifications');
    v_enqueue_notification_fn := pg_catalog.to_regprocedure(
        'private.enqueue_notification(uuid,text,text,text,text,text,jsonb)'
    );
    v_critical_push_fn := pg_catalog.to_regprocedure(
        'private.critical_push_notification_types()'
    );
    v_save_fn := pg_catalog.to_regprocedure(
        'public.save_craftsman_correction(uuid,jsonb)'
    );
    v_resubmit_fn := pg_catalog.to_regprocedure(
        'public.resubmit_craftsman_correction(uuid)'
    );
    v_guard_fn := pg_catalog.to_regprocedure(
        'private.guard_craftsman_client_update()'
    );

    IF v_cp_rel IS NULL
       OR v_rt_rel IS NULL
       OR v_audit_rel IS NULL
       OR v_notifications_rel IS NULL
    THEN
        RAISE EXCEPTION
            'MIGRATION_STATE_ERROR: required Craftsman correction tables are missing';
    END IF;

    IF v_save_fn IS NOT NULL OR v_resubmit_fn IS NOT NULL THEN
        RAISE EXCEPTION
            'MIGRATION_STATE_ERROR: correction RPC already exists';
    END IF;

    IF v_guard_fn IS NULL THEN
        RAISE EXCEPTION
            'MIGRATION_STATE_ERROR: private.guard_craftsman_client_update() is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        WHERE tg.tgrelid = 'public.craftsman_profiles'::regclass
          AND tg.tgname = 'trg_craftsman_profiles_client_update_guard'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: existing craftsman client update guard trigger is missing';
    END IF;

    -- HARD DEPENDENCY: this migration deliberately lets authenticated Admins
    -- pass through the craftsman client guard because Admin KYC protection is
    -- owned by the dedicated 3.15.8 write-fence trigger. Never apply this
    -- migration without that fence.
    IF pg_catalog.to_regprocedure(
        'private.enforce_admin_kyc_write_fence()'
    ) IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.enforce_admin_kyc_write_fence() is missing; apply the Admin KYC lifecycle migration first';
    END IF;

    IF pg_catalog.to_regclass('private.admin_kyc_write_contexts') IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.admin_kyc_write_contexts is missing; apply the Admin KYC lifecycle migration first';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        WHERE tg.tgrelid = 'public.craftsman_profiles'::regclass
          AND tg.tgname = 'trg_admin_kyc_write_fence'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: trg_admin_kyc_write_fence is missing; Admin KYC-controlled columns would otherwise be directly writable';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.enforce_admin_kyc_write_fence()'::regprocedure
          AND p.prosecdef
          AND EXISTS (
              SELECT 1
              FROM unnest(p.proconfig) AS cfg
              WHERE cfg IN ('search_path=', 'search_path=""')
          )
    ) THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: Admin KYC write-fence must remain SECURITY DEFINER with an empty search_path';
    END IF;

    SELECT pg_catalog.pg_get_functiondef(
        'private.enforce_admin_kyc_write_fence()'::regprocedure
    )
    INTO v_guard_def;

    IF v_guard_def IS NULL
       OR position('admin_kyc_write_contexts' IN v_guard_def) = 0
       OR position('NEW.kyc_status IS DISTINCT FROM OLD.kyc_status' IN v_guard_def) = 0
       OR position('pg_catalog.pg_backend_pid()' IN v_guard_def) = 0
    THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: Admin KYC write-fence source does not match the required context/field guard';
    END IF;

    -- The Admin fence is only safe when its capability table remains
    -- unreachable to application roles. The fence source proves that it
    -- consults the table; this gate proves that the table itself is still
    -- server-only and empty before this migration replaces the craftsman guard.
    IF pg_catalog.has_table_privilege('authenticated', 'private.admin_kyc_write_contexts', 'SELECT')
       OR pg_catalog.has_table_privilege('authenticated', 'private.admin_kyc_write_contexts', 'INSERT')
       OR pg_catalog.has_table_privilege('authenticated', 'private.admin_kyc_write_contexts', 'UPDATE')
       OR pg_catalog.has_table_privilege('authenticated', 'private.admin_kyc_write_contexts', 'DELETE')
       OR pg_catalog.has_table_privilege('anon', 'private.admin_kyc_write_contexts', 'SELECT')
       OR pg_catalog.has_table_privilege('anon', 'private.admin_kyc_write_contexts', 'INSERT')
       OR pg_catalog.has_table_privilege('anon', 'private.admin_kyc_write_contexts', 'UPDATE')
       OR pg_catalog.has_table_privilege('anon', 'private.admin_kyc_write_contexts', 'DELETE')
       OR pg_catalog.has_table_privilege('service_role', 'private.admin_kyc_write_contexts', 'SELECT')
       OR pg_catalog.has_table_privilege('service_role', 'private.admin_kyc_write_contexts', 'INSERT')
       OR pg_catalog.has_table_privilege('service_role', 'private.admin_kyc_write_contexts', 'UPDATE')
       OR pg_catalog.has_table_privilege('service_role', 'private.admin_kyc_write_contexts', 'DELETE')
    THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: Admin KYC write context table must remain server-only';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM private.admin_kyc_write_contexts
    ) THEN
        RAISE EXCEPTION
            'STATE_ERROR: Admin KYC write context table must be empty before correction workflow installation';
    END IF;

    IF pg_catalog.to_regclass('private.craftsman_correction_write_contexts') IS NOT NULL THEN
        RAISE EXCEPTION
            'MIGRATION_STATE_ERROR: private.craftsman_correction_write_contexts already exists';
    END IF;

    IF v_enqueue_notification_fn IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: canonical scalar notification enqueue primitive is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.oid = v_enqueue_notification_fn
          AND p.prosecdef
          AND EXISTS (
              SELECT 1
              FROM unnest(p.proconfig) AS cfg
              WHERE cfg IN ('search_path=', 'search_path=""')
          )
    ) THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: canonical scalar notification enqueue primitive must remain SECURITY DEFINER with an empty search_path';
    END IF;

    -- HARD CONTRACT: the correction RPCs below call the scalar primitive by
    -- positional arguments. A parameter-order drift would be especially dangerous
    -- because a deep_link/dedupe_key swap could still produce a valid INSERT while
    -- silently breaking notification idempotency. The regprocedure above pins the
    -- argument TYPES; this gate additionally pins the established argument NAMES/ORDER
    -- and return type, then emits the live signature for lab evidence.
    SELECT p.proargnames
    INTO v_enqueue_arg_names
    FROM pg_catalog.pg_proc p
    WHERE p.oid = v_enqueue_notification_fn;

    IF pg_catalog.pg_get_function_result(v_enqueue_notification_fn) IS DISTINCT FROM 'uuid'
       OR v_enqueue_arg_names IS DISTINCT FROM ARRAY[
            'p_user_id',
            'p_notification_type',
            'p_title',
            'p_body',
            'p_deep_link',
            'p_dedupe_key',
            'p_payload'
       ]::text[]
    THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.enqueue_notification signature must be (p_user_id uuid, p_notification_type text, p_title text, p_body text, p_deep_link text, p_dedupe_key text, p_payload jsonb) RETURNS uuid';
    END IF;

    RAISE NOTICE
        'VERIFY enqueue_notification signature: (%) -> %',
        pg_catalog.pg_get_function_arguments(v_enqueue_notification_fn),
        pg_catalog.pg_get_function_result(v_enqueue_notification_fn);

    -- Client boundary only: the pre-existing internal primitive must not be
    -- callable by anon/authenticated. Trusted server-role grants are deliberately
    -- not constrained here because this migration does not own that primitive's ACL.
    IF pg_catalog.has_function_privilege('authenticated', v_enqueue_notification_fn, 'EXECUTE')
       OR pg_catalog.has_function_privilege('anon', v_enqueue_notification_fn, 'EXECUTE')
    THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: canonical scalar notification enqueue primitive must not be reachable by client roles';
    END IF;

    IF v_critical_push_fn IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.critical_push_notification_types() is missing; KYC_RESUBMITTED in-app-only behavior cannot be verified';
    END IF;

    SELECT private.critical_push_notification_types()
    INTO v_critical_push_types;

    IF v_critical_push_types IS NULL
       OR 'KYC_RESUBMITTED' = ANY (v_critical_push_types)
    THEN
        RAISE EXCEPTION
            'NOTIFICATION_CONTRACT_ERROR: KYC_RESUBMITTED must remain in-app-only and must not be in critical_push_notification_types()';
    END IF;

    RAISE NOTICE
        'VERIFY critical_push_notification_types(): KYC_RESUBMITTED absent (in-app-only contract preserved)';

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.notifications'::regclass
          AND c.conname = 'notifications_type_known'
          AND position('MATCH_CREATED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
          AND position('JOB_EXPIRED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
          AND position('JOB_AVAILABLE' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
          AND position('KYC_SUBMITTED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
          AND position('KYC_REJECTED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
          AND position('KYC_APPROVED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
          AND position('KYC_SUSPENDED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
          AND position('CORRECTION_REQUIRED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
    ) THEN
        RAISE EXCEPTION
            'NOTIFICATION_CONTRACT_ERROR: notifications_type_known does not match the established current notification allow-list';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.notifications n
        WHERE n.notification_type NOT IN (
            'MATCH_CREATED',
            'JOB_EXPIRED',
            'JOB_AVAILABLE',
            'KYC_SUBMITTED',
            'KYC_REJECTED',
            'KYC_APPROVED',
            'KYC_SUSPENDED',
            'CORRECTION_REQUIRED'
        )
    ) THEN
        RAISE EXCEPTION
            'NOTIFICATION_CONTRACT_ERROR: existing notifications contain an unrecognized notification type';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        WHERE tg.tgrelid = 'public.craftsman_review_tasks'::regclass
          AND tg.tgname = 'trg_review_tasks_flow'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: existing craftsman_review_tasks flow trigger is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'public.craftsman_review_tasks'::regclass
          AND c.relname = 'uq_review_tasks_pending'
          AND i.indpred IS NOT NULL
    ) THEN
        RAISE EXCEPTION
            'INDEX_ERROR: uq_review_tasks_pending is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.craftsman_review_tasks'::regclass
          AND c.conname = 'craftsman_review_task_resolution_consistency'
    ) THEN
        RAISE EXCEPTION
            'CONSTRAINT_ERROR: craftsman_review_task_resolution_consistency is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        WHERE tg.tgrelid = 'public.audit_logs'::regclass
          AND tg.tgname = 'trg_audit_logs_immutable'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: audit_logs immutable trigger is missing; correction replay/history evidence cannot be trusted';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = 'public.craftsman_profiles'::regclass
          AND a.attname = 'base_location'
          AND a.attnum > 0
          AND NOT a.attisdropped
    )
    OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = 'public.craftsman_profiles'::regclass
          AND a.attname = 'base_location_address'
          AND a.attnum > 0
          AND NOT a.attisdropped
    )
    OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = 'public.craftsman_profiles'::regclass
          AND a.attname = 'national_id_front_url'
          AND a.attnum > 0
          AND NOT a.attisdropped
    )
    OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = 'public.craftsman_profiles'::regclass
          AND a.attname = 'national_id_back_url'
          AND a.attnum > 0
          AND NOT a.attisdropped
    )
    THEN
        RAISE EXCEPTION
            'SCHEMA_ERROR: supported correction columns are incomplete';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = 'public.craftsman_review_tasks'::regclass
          AND a.attname = 'fields_to_correct'
          AND a.attnum > 0
          AND NOT a.attisdropped
    )
    THEN
        RAISE EXCEPTION
            'SCHEMA_ERROR: craftsman_review_tasks.fields_to_correct is missing';
    END IF;

    -- Confirm the current profile guard exposes the expected direct-client
    -- state-machine boundaries before this migration replaces it with the
    -- correction-aware equivalent.
    SELECT pg_catalog.pg_get_functiondef('private.guard_craftsman_client_update()'::regprocedure)
    INTO v_guard_def;

    IF v_guard_def IS NULL
       OR position('OLD.kyc_status = ''PENDING_REVIEW''' IN v_guard_def) = 0
       OR position('OLD.kyc_status = ''REJECTED''' IN v_guard_def) = 0
       OR position('OLD.kyc_status = ''SUSPENDED''' IN v_guard_def) = 0
       OR position('OLD.kyc_status = ''APPROVED''' IN v_guard_def) = 0
       OR position('NEW.review_round IS DISTINCT FROM OLD.review_round' IN v_guard_def) = 0
    THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: existing craftsman client-update guard does not match the required baseline state matrix';
    END IF;

    -- Do not commit this migration while an existing PENDING correction task
    -- contains a field outside this unit's executable contract. Such a row
    -- would otherwise become an unreachable/dead-end task after deployment.
    IF EXISTS (
        SELECT 1
        FROM public.craftsman_review_tasks rt
        WHERE rt.status = 'PENDING'
          AND (
              rt.fields_to_correct IS NULL
              OR pg_catalog.jsonb_typeof(rt.fields_to_correct) <> 'object'
              OR CASE
                    WHEN pg_catalog.jsonb_typeof(rt.fields_to_correct) = 'object'
                    THEN NOT EXISTS (
                        SELECT 1 FROM pg_catalog.jsonb_object_keys(rt.fields_to_correct)
                    )
                    ELSE false
                END
              OR CASE
                    WHEN pg_catalog.jsonb_typeof(rt.fields_to_correct) = 'object'
                    THEN EXISTS (
                        SELECT 1
                        FROM pg_catalog.jsonb_object_keys(rt.fields_to_correct) AS key
                        WHERE key NOT IN (
                            'base_location',
                            'base_location_address',
                            'national_id_front_url',
                            'national_id_back_url'
                        )
                    )
                    ELSE false
                END
              OR CASE
                    WHEN pg_catalog.jsonb_typeof(rt.fields_to_correct) = 'object'
                    THEN EXISTS (
                        SELECT 1
                        FROM pg_catalog.jsonb_each(rt.fields_to_correct) AS item(key, value)
                        WHERE pg_catalog.jsonb_typeof(item.value) <> 'string'
                           OR pg_catalog.btrim(item.value #>> '{}') = ''
                    )
                    ELSE false
                END
          )
    ) THEN
        RAISE EXCEPTION
            'MIGRATION_STATE_ERROR: an existing PENDING correction task contains an unsupported or invalid correction field contract';
    END IF;

    RAISE NOTICE 'CORRECTION WORKFLOW PREFLIGHT PASSED';
END;
$preflight$;
-- ============================================================================
-- 1. NOTIFICATION TYPE — KYC_RESUBMITTED
-- ============================================================================
-- CORRECTION_REQUIRED means a correction task is currently required. It must
-- not be reused for the receipt emitted after the task has been resolved.
-- The current allow-list is preserved and the distinct KYC_RESUBMITTED type is
-- added through an idempotent constraint replacement.
-- ============================================================================
DO $notification_type$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.notifications'::regclass
          AND c.conname = 'notifications_type_known'
          AND position('KYC_RESUBMITTED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
    ) THEN
        ALTER TABLE public.notifications
        DROP CONSTRAINT notifications_type_known;

        ALTER TABLE public.notifications
        ADD CONSTRAINT notifications_type_known
        CHECK (notification_type IN (
            'MATCH_CREATED',
            'JOB_EXPIRED',
            'JOB_AVAILABLE',
            'KYC_SUBMITTED',
            'KYC_REJECTED',
            'KYC_APPROVED',
            'KYC_SUSPENDED',
            'CORRECTION_REQUIRED',
            'KYC_RESUBMITTED'
        ));
    END IF;
END;
$notification_type$;
DO $notification_postcheck$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.notifications'::regclass
          AND c.conname = 'notifications_type_known'
          AND position('KYC_RESUBMITTED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
          AND position('CORRECTION_REQUIRED' IN pg_catalog.pg_get_constraintdef(c.oid)) > 0
    ) THEN
        RAISE EXCEPTION
            'NOTIFICATION_CONTRACT_ERROR: KYC_RESUBMITTED was not installed into notifications_type_known';
    END IF;
END;
$notification_postcheck$;
-- ============================================================================
-- 2. TRANSACTION-SCOPED CRAFTSMAN CORRECTION WRITE CONTEXT
-- ============================================================================
-- This is NOT a draft-data table. It is an internal authorization fence that
-- lets the SECURITY DEFINER RPC perform tightly scoped writes which the normal
-- authenticated craftsman trigger correctly rejects.
--
-- Scope is tied to:
--   backend_pid + actor_id + craftsman_id + review_task_id + operation
--
-- The RPC inserts the context immediately before its controlled UPDATE,
-- deletes it immediately afterwards, and any failure rolls the row back.
-- ============================================================================
CREATE TABLE private.craftsman_correction_write_contexts (
    backend_pid     integer NOT NULL,
    actor_id        uuid NOT NULL,
    craftsman_id    uuid NOT NULL,
    review_task_id  uuid NOT NULL,
    operation       text NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),

    CONSTRAINT craftsman_correction_write_contexts_pkey
        PRIMARY KEY (backend_pid, craftsman_id, review_task_id),

    CONSTRAINT craftsman_correction_write_contexts_operation_chk
        CHECK (operation IN ('SAVE', 'RESUBMIT'))
);
REVOKE ALL ON TABLE private.craftsman_correction_write_contexts
FROM PUBLIC, anon, authenticated, service_role;
-- ============================================================================
-- 3. ENFORCE THE CURRENT CORRECTION-TASK FIELD CONTRACT AT TASK CREATION
-- ============================================================================
-- The Admin REQUEST_CORRECTION RPC stores field->reason in
-- craftsman_review_tasks.fields_to_correct. This migration deliberately
-- supports only the four correction fields in this unit. Any future/unsupported
-- field must fail at task creation instead of creating a correction task that
-- the craftsman cannot complete.
-- Existing historical rows are not rewritten. The trigger applies to new
-- INSERTs and future changes to fields_to_correct.
-- ============================================================================
CREATE OR REPLACE FUNCTION private.validate_craftsman_correction_task_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_key text;
BEGIN
    IF NEW.fields_to_correct IS NULL
       OR pg_catalog.jsonb_typeof(NEW.fields_to_correct) <> 'object'
       OR (
            pg_catalog.jsonb_typeof(NEW.fields_to_correct) = 'object'
            AND NOT EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_object_keys(NEW.fields_to_correct)
            )
          ) THEN
        RAISE EXCEPTION
            'INVALID_REVIEW_TASK: fields_to_correct must be a non-empty JSON object';
    END IF;

    FOR v_key IN
        SELECT key
        FROM pg_catalog.jsonb_object_keys(NEW.fields_to_correct) AS key
    LOOP
        IF v_key NOT IN (
            'base_location',
            'base_location_address',
            'national_id_front_url',
            'national_id_back_url'
        ) THEN
            RAISE EXCEPTION
                'UNSUPPORTED_CORRECTION_FIELD: Requested field % is not supported by the current correction workflow',
                v_key;
        END IF;

        IF pg_catalog.jsonb_typeof(NEW.fields_to_correct -> v_key) <> 'string'
           OR pg_catalog.btrim(NEW.fields_to_correct ->> v_key) = '' THEN
            RAISE EXCEPTION
                'INVALID_REVIEW_TASK: Each correction field must map to a non-blank reason string';
        END IF;
    END LOOP;

    RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION private.validate_craftsman_correction_task_fields()
FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS trg_review_tasks_correction_field_contract
ON public.craftsman_review_tasks;
CREATE TRIGGER trg_review_tasks_correction_field_contract
BEFORE INSERT OR UPDATE OF fields_to_correct
ON public.craftsman_review_tasks
FOR EACH ROW
EXECUTE FUNCTION private.validate_craftsman_correction_task_fields();
-- ============================================================================
-- 4. REPLACE CLIENT UPDATE GUARD — PRESERVE EXISTING MATRIX + EXPLICIT
--    CORRECTION CONTEXT BYPASS WITH FIELD-LEVEL LIMITS
-- ============================================================================
-- The normal authenticated-client guard remains unchanged outside the exact
-- correction context. Inside the correction context:
--   SAVE     may change only the four supported correction columns.
--   RESUBMIT may change only review_round, exactly +1.
-- Every identity/review/status/availability/specialty field remains protected.
-- ============================================================================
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
            -- SAVE may change only these four supported correction fields.
            IF NEW.primary_craft_id IS DISTINCT FROM OLD.primary_craft_id
               OR NEW.is_available IS DISTINCT FROM OLD.is_available
               OR NEW.review_round IS DISTINCT FROM OLD.review_round THEN
                RAISE EXCEPTION
                    'Correction SAVE cannot change specialty, availability, or review_round';
            END IF;

            RETURN NEW;
        END IF;

        IF v_correction_operation = 'RESUBMIT' THEN
            -- RESUBMIT changes only the review round, exactly once.
            IF NEW.primary_craft_id IS DISTINCT FROM OLD.primary_craft_id
               OR NEW.is_available IS DISTINCT FROM OLD.is_available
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
                'Approved craftsmen may only change availability and base location (specialty changes go through the dedicated workflow)';
        END IF;
    END IF;

    RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION private.guard_craftsman_client_update()
FROM PUBLIC, anon, authenticated, service_role;
-- ============================================================================
-- 5. SAVE CORRECTION RPC
-- ============================================================================
CREATE FUNCTION public.save_craftsman_correction(
    p_review_task_id uuid,
    p_changes       jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_actor_id                 uuid := auth.uid();
    v_actor_role               public.user_role;
    v_task_craftsman_id        uuid;
    v_task_round               integer;
    v_task_status              public.review_task_status;
    v_fields_to_correct        jsonb;
    v_profile_round            integer;
    v_status                   public.kyc_status;
    v_old_location             public.geometry;
    v_old_address              text;
    v_old_front                text;
    v_old_back                 text;
    v_new_location             public.geometry;
    v_new_address              text;
    v_new_front                text;
    v_new_back                 text;
    v_key                      text;
    v_value                    jsonb;
    v_lat_numeric              numeric;
    v_lng_numeric              numeric;
    v_lat                      double precision;
    v_lng                      double precision;
    v_changed_fields           text[] := '{}'::text[];
    v_change_evidence          jsonb := '{}'::jsonb;
    v_replay_evidence           jsonb := '{}'::jsonb;
    v_backend_pid              integer := pg_catalog.pg_backend_pid();
BEGIN
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION
            'AUTH_REQUIRED: Craftsman correction save requires authentication';
    END IF;

    SELECT private.auth_user_role()
    INTO v_actor_role;

    IF v_actor_role IS DISTINCT FROM 'craftsman' THEN
        RAISE EXCEPTION
            'FORBIDDEN_ROLE: Only craftsmen can save KYC corrections';
    END IF;

    IF p_review_task_id IS NULL THEN
        RAISE EXCEPTION
            'REVIEW_TASK_ID_REQUIRED: review task id must not be null';
    END IF;

    IF p_changes IS NULL
       OR pg_catalog.jsonb_typeof(p_changes) <> 'object'
       OR (
            pg_catalog.jsonb_typeof(p_changes) = 'object'
            AND NOT EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_object_keys(p_changes)
            )
          ) THEN
        RAISE EXCEPTION
            'INVALID_CHANGES: p_changes must be a non-empty JSON object';
    END IF;

    -- LOCK ORDER: craftsman_profiles -> craftsman_review_tasks.
    -- This matches the existing Admin KYC RPC ordering and avoids introducing
    -- a reverse lock hierarchy in the dependent correction workflow.
    SELECT
        cp.kyc_status,
        cp.review_round,
        cp.base_location,
        cp.base_location_address,
        cp.national_id_front_url,
        cp.national_id_back_url
    INTO
        v_status,
        v_profile_round,
        v_old_location,
        v_old_address,
        v_old_front,
        v_old_back
    FROM public.craftsman_profiles cp
    WHERE cp.id = v_actor_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'CRAFTSMAN_NOT_FOUND: Craftsman profile does not exist';
    END IF;

    IF v_status <> 'PENDING_REVIEW' THEN
        RAISE EXCEPTION
            'INVALID_KYC_STATE: Corrections can only be saved while status is PENDING_REVIEW (current=%)',
            v_status;
    END IF;

    SELECT
        rt.craftsman_id,
        rt.review_round,
        rt.status,
        rt.fields_to_correct
    INTO
        v_task_craftsman_id,
        v_task_round,
        v_task_status,
        v_fields_to_correct
    FROM public.craftsman_review_tasks rt
    WHERE rt.id = p_review_task_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'REVIEW_TASK_NOT_FOUND: Review task % does not exist',
            p_review_task_id;
    END IF;

    IF v_task_craftsman_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION
            'REVIEW_TASK_NOT_OWNED: Review task does not belong to the authenticated craftsman';
    END IF;

    IF v_task_status <> 'PENDING' THEN
        RAISE EXCEPTION
            'REVIEW_TASK_NOT_PENDING: Review task % is not PENDING',
            p_review_task_id;
    END IF;

    IF v_task_round IS DISTINCT FROM v_profile_round THEN
        RAISE EXCEPTION
            'REVIEW_ROUND_MISMATCH: Review task round % does not match profile round %',
            v_task_round,
            v_profile_round;
    END IF;

    IF v_fields_to_correct IS NULL
       OR pg_catalog.jsonb_typeof(v_fields_to_correct) <> 'object'
       OR NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(v_fields_to_correct)) THEN
        RAISE EXCEPTION
            'INVALID_REVIEW_TASK: fields_to_correct must be a non-empty JSON object';
    END IF;

    -- Validate every incoming key before mutating anything.
    FOR v_key IN
        SELECT key
        FROM pg_catalog.jsonb_object_keys(p_changes) AS key
    LOOP
        IF v_key NOT IN (
            'base_location',
            'base_location_address',
            'national_id_front_url',
            'national_id_back_url'
        ) THEN
            RAISE EXCEPTION
                'UNSUPPORTED_CORRECTION_FIELD: Field % is outside this correction workflow',
                v_key;
        END IF;

        IF NOT (v_fields_to_correct ? v_key) THEN
            RAISE EXCEPTION
                'FIELD_NOT_REQUESTED: Field % was not requested by the administration',
                v_key;
        END IF;

        v_value := p_changes -> v_key;

        IF v_value IS NULL
           OR pg_catalog.jsonb_typeof(v_value) = 'null' THEN
            RAISE EXCEPTION
                'INVALID_FIELD_VALUE: Field % cannot be null',
                v_key;
        END IF;
    END LOOP;

    -- Parse / validate base_location only when supplied.
    v_new_location := v_old_location;
    IF p_changes ? 'base_location' THEN
        v_value := p_changes -> 'base_location';

        IF pg_catalog.jsonb_typeof(v_value) <> 'object'
           OR (
                pg_catalog.jsonb_typeof(v_value) = 'object'
                AND (
                    NOT (v_value ? 'latitude')
                    OR NOT (v_value ? 'longitude')
                    OR pg_catalog.jsonb_typeof(v_value -> 'latitude') <> 'number'
                    OR pg_catalog.jsonb_typeof(v_value -> 'longitude') <> 'number'
                    OR EXISTS (
                        SELECT 1
                        FROM pg_catalog.jsonb_object_keys(v_value) AS key
                        WHERE key NOT IN ('latitude', 'longitude')
                    )
                )
              )
        THEN
            RAISE EXCEPTION
                'INVALID_FIELD_VALUE: base_location must contain only numeric latitude and longitude';
        END IF;

        -- Parse through numeric first so extreme JSON exponents such as
        -- 1e400 are rejected by the business-range check instead of failing at
        -- an out-of-range double-precision cast. Convert to double precision only
        -- after the numeric value is known to be within the legal coordinate range.
        v_lat_numeric := (v_value ->> 'latitude')::numeric;
        v_lng_numeric := (v_value ->> 'longitude')::numeric;

        IF v_lat_numeric < -90 OR v_lat_numeric > 90 THEN
            RAISE EXCEPTION
                'INVALID_FIELD_VALUE: base_location latitude must be between -90 and 90';
        END IF;

        IF v_lng_numeric < -180 OR v_lng_numeric > 180 THEN
            RAISE EXCEPTION
                'INVALID_FIELD_VALUE: base_location longitude must be between -180 and 180';
        END IF;

        v_lat := v_lat_numeric::double precision;
        v_lng := v_lng_numeric::double precision;

        v_new_location := public.ST_SetSRID(
            public.ST_MakePoint(v_lng, v_lat),
            4326
        );
    END IF;

    v_new_address := v_old_address;
    IF p_changes ? 'base_location_address' THEN
        IF pg_catalog.jsonb_typeof(p_changes -> 'base_location_address') <> 'string'
           OR pg_catalog.btrim(p_changes ->> 'base_location_address') = ''
        THEN
            RAISE EXCEPTION
                'INVALID_FIELD_VALUE: base_location_address must be a non-blank string';
        END IF;
        v_new_address := pg_catalog.btrim(p_changes ->> 'base_location_address');
    END IF;

    v_new_front := v_old_front;
    IF p_changes ? 'national_id_front_url' THEN
        IF pg_catalog.jsonb_typeof(p_changes -> 'national_id_front_url') <> 'string'
           OR pg_catalog.btrim(p_changes ->> 'national_id_front_url') = ''
        THEN
            RAISE EXCEPTION
                'INVALID_FIELD_VALUE: national_id_front_url must be a non-blank string';
        END IF;
        v_new_front := pg_catalog.btrim(p_changes ->> 'national_id_front_url');
    END IF;

    v_new_back := v_old_back;
    IF p_changes ? 'national_id_back_url' THEN
        IF pg_catalog.jsonb_typeof(p_changes -> 'national_id_back_url') <> 'string'
           OR pg_catalog.btrim(p_changes ->> 'national_id_back_url') = ''
        THEN
            RAISE EXCEPTION
                'INVALID_FIELD_VALUE: national_id_back_url must be a non-blank string';
        END IF;
        v_new_back := pg_catalog.btrim(p_changes ->> 'national_id_back_url');
    END IF;

    -- Determine actual changes and record SAVE evidence for every field supplied
    -- by this SAVE call. A requested field may already contain the required
    -- value; an explicit SAVE still records that the client persisted/completed it.
    IF p_changes ? 'base_location' THEN
        v_changed_fields := CASE
            WHEN (
                CASE
                    WHEN v_new_location IS NULL THEN NULL
                    ELSE pg_catalog.encode(
                        public.ST_AsEWKB(v_new_location),
                        'hex'
                    )
                END
                IS DISTINCT FROM
                CASE
                    WHEN v_old_location IS NULL THEN NULL
                    ELSE pg_catalog.encode(
                        public.ST_AsEWKB(v_old_location),
                        'hex'
                    )
                END
            )
            THEN pg_catalog.array_append(v_changed_fields, 'base_location')
            ELSE v_changed_fields
        END;
        v_change_evidence := v_change_evidence ||
            pg_catalog.jsonb_build_object(
                'base_location',
                pg_catalog.jsonb_build_object(
                    'old_fingerprint',
                        CASE
                            WHEN v_old_location IS NULL THEN NULL
                            ELSE pg_catalog.md5(
                                pg_catalog.encode(public.ST_AsEWKB(v_old_location), 'hex')
                            )
                        END,
                    'new_fingerprint',
                        pg_catalog.md5(
                            pg_catalog.encode(public.ST_AsEWKB(v_new_location), 'hex')
                        )
                )
            );
        v_replay_evidence := v_replay_evidence ||
            pg_catalog.jsonb_build_object(
                'base_location',
                pg_catalog.jsonb_build_object(
                    'new_fingerprint',
                    pg_catalog.md5(
                        pg_catalog.encode(public.ST_AsEWKB(v_new_location), 'hex')
                    )
                )
            );
    END IF;

    IF p_changes ? 'base_location_address' THEN
        v_changed_fields := CASE
            WHEN v_new_address IS DISTINCT FROM v_old_address
            THEN pg_catalog.array_append(v_changed_fields, 'base_location_address')
            ELSE v_changed_fields
        END;
        v_change_evidence := v_change_evidence ||
            pg_catalog.jsonb_build_object(
                'base_location_address',
                pg_catalog.jsonb_build_object(
                    'old_fingerprint',
                        CASE WHEN v_old_address IS NULL THEN NULL ELSE pg_catalog.md5(v_old_address) END,
                    'new_fingerprint',
                        pg_catalog.md5(v_new_address)
                )
            );
        v_replay_evidence := v_replay_evidence ||
            pg_catalog.jsonb_build_object(
                'base_location_address',
                pg_catalog.jsonb_build_object(
                    'new_fingerprint',
                    pg_catalog.md5(v_new_address)
                )
            );
    END IF;

    IF p_changes ? 'national_id_front_url' THEN
        v_changed_fields := CASE
            WHEN v_new_front IS DISTINCT FROM v_old_front
            THEN pg_catalog.array_append(v_changed_fields, 'national_id_front_url')
            ELSE v_changed_fields
        END;
        v_change_evidence := v_change_evidence ||
            pg_catalog.jsonb_build_object(
                'national_id_front_url',
                pg_catalog.jsonb_build_object(
                    'old_fingerprint',
                        CASE WHEN v_old_front IS NULL THEN NULL ELSE pg_catalog.md5(v_old_front) END,
                    'new_fingerprint',
                        pg_catalog.md5(v_new_front)
                )
            );
        v_replay_evidence := v_replay_evidence ||
            pg_catalog.jsonb_build_object(
                'national_id_front_url',
                pg_catalog.jsonb_build_object(
                    'new_fingerprint',
                    pg_catalog.md5(v_new_front)
                )
            );
    END IF;

    IF p_changes ? 'national_id_back_url' THEN
        v_changed_fields := CASE
            WHEN v_new_back IS DISTINCT FROM v_old_back
            THEN pg_catalog.array_append(v_changed_fields, 'national_id_back_url')
            ELSE v_changed_fields
        END;
        v_change_evidence := v_change_evidence ||
            pg_catalog.jsonb_build_object(
                'national_id_back_url',
                pg_catalog.jsonb_build_object(
                    'old_fingerprint',
                        CASE WHEN v_old_back IS NULL THEN NULL ELSE pg_catalog.md5(v_old_back) END,
                    'new_fingerprint',
                        pg_catalog.md5(v_new_back)
                )
            );
        v_replay_evidence := v_replay_evidence ||
            pg_catalog.jsonb_build_object(
                'national_id_back_url',
                pg_catalog.jsonb_build_object(
                    'new_fingerprint',
                    pg_catalog.md5(v_new_back)
                )
            );
    END IF;

    -- SAVE replay is keyed to the latest SAVE audit for this task and the
    -- authoritative desired-value fingerprints. The previous value is NOT part
    -- of replay identity because a legitimate first SAVE changes that old value.
    -- Restricting the match to the latest task SAVE prevents an older historical
    -- SAVE from being reused after a later SAVE changed the field away and back.
    -- RESPONSE SEMANTICS: on an idempotent replay, changed_fields/no_change
    -- describe the current persisted delta at replay time. They do not restate
    -- the historical delta of the original SAVE operation; clients must branch
    -- on idempotent_replay when interpreting the response.
    IF EXISTS (
        SELECT 1
        FROM public.audit_logs al
        WHERE al.id = (
            SELECT latest.id
            FROM public.audit_logs latest
            WHERE latest.entity_type = 'craftsman'
              AND latest.entity_id = v_actor_id
              AND latest.actor_id = v_actor_id
              AND latest.action = 'KYC_CORRECTION_SAVED'
              AND latest.payload ->> 'review_task_id' = p_review_task_id::text
            ORDER BY latest.created_at DESC, latest.id DESC
            LIMIT 1
        )
          AND pg_catalog.cardinality(
                (
                    SELECT pg_catalog.array_agg(field_name ORDER BY field_name)
                    FROM pg_catalog.jsonb_array_elements_text(
                        al.payload -> 'saved_fields'
                    ) AS sf(field_name)
                )
              ) = pg_catalog.cardinality(
                ARRAY(
                    SELECT key
                    FROM pg_catalog.jsonb_object_keys(p_changes) AS key
                )
              )
          AND (al.payload -> 'saved_fields') @> pg_catalog.to_jsonb(ARRAY(
              SELECT key
              FROM pg_catalog.jsonb_object_keys(p_changes) AS key
          ))
          AND (al.payload -> 'change_evidence') @> v_replay_evidence
    ) THEN
        RETURN pg_catalog.jsonb_build_object(
            'result', 'ok',
            'action', 'SAVE_CORRECTION',
            'review_task_id', p_review_task_id,
            'craftsman_id', v_actor_id,
            'review_round', v_profile_round,
            'changed_fields', v_changed_fields,
            'saved_fields', ARRAY(SELECT key FROM pg_catalog.jsonb_object_keys(p_changes) AS key),
            'no_change', (pg_catalog.cardinality(v_changed_fields) = 0),
            'idempotent_replay', true
        );
    END IF;

    INSERT INTO private.craftsman_correction_write_contexts (
        backend_pid,
        actor_id,
        craftsman_id,
        review_task_id,
        operation
    ) VALUES (
        v_backend_pid,
        v_actor_id,
        v_actor_id,
        p_review_task_id,
        'SAVE'
    );

    UPDATE public.craftsman_profiles
    SET
        base_location = v_new_location,
        base_location_address = v_new_address,
        national_id_front_url = v_new_front,
        national_id_back_url = v_new_back
    WHERE id = v_actor_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'INTERNAL_CORRECTION_STATE_ERROR: Craftsman profile disappeared during correction save';
    END IF;

    DELETE FROM private.craftsman_correction_write_contexts
    WHERE backend_pid = v_backend_pid
      AND actor_id = v_actor_id
      AND craftsman_id = v_actor_id
      AND review_task_id = p_review_task_id
      AND operation = 'SAVE';

    INSERT INTO public.audit_logs (
        actor_id,
        action,
        entity_type,
        entity_id,
        payload
    ) VALUES (
        v_actor_id,
        'KYC_CORRECTION_SAVED',
        'craftsman',
        v_actor_id,
        pg_catalog.jsonb_build_object(
            'review_task_id', p_review_task_id,
            'review_round', v_profile_round,
            'saved_fields', ARRAY(SELECT key FROM pg_catalog.jsonb_object_keys(p_changes) AS key),
            'changed_fields', v_changed_fields,
            'no_change', (pg_catalog.cardinality(v_changed_fields) = 0),
            'change_evidence', v_change_evidence
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'result', 'ok',
        'action', 'SAVE_CORRECTION',
        'review_task_id', p_review_task_id,
        'craftsman_id', v_actor_id,
        'review_round', v_profile_round,
        'changed_fields', v_changed_fields,
        'saved_fields', ARRAY(SELECT key FROM pg_catalog.jsonb_object_keys(p_changes) AS key),
        'no_change', (pg_catalog.cardinality(v_changed_fields) = 0),
        'idempotent_replay', false
    );

END;
$function$;
REVOKE ALL ON FUNCTION public.save_craftsman_correction(uuid, jsonb)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_craftsman_correction(uuid, jsonb)
TO authenticated;
COMMENT ON FUNCTION public.save_craftsman_correction(uuid, jsonb)
IS 'Canonical authenticated-craftsman correction SAVE operation. Uses the existing review task fields_to_correct JSONB as a per-task allow-list, writes only the four supported correction fields, leaves KYC status/task state unchanged, and records SAVE evidence in audit_logs using non-reversible fingerprints rather than raw correction values. An explicit SAVE of an already-correct requested field records completion evidence; repeated identical SAVE requests replay against the latest matching audit for the same task and desired persisted values without creating duplicate audit rows. On an idempotent replay, changed_fields/no_change describe the current persisted delta at replay time; clients must branch on idempotent_replay when interpreting the response rather than treating that delta as the historical result of the original SAVE operation.';
-- ============================================================================
-- 6. RESUBMIT CORRECTION RPC
-- ============================================================================
CREATE FUNCTION public.resubmit_craftsman_correction(
    p_review_task_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_actor_id                 uuid := auth.uid();
    v_actor_role               public.user_role;
    v_task_craftsman_id        uuid;
    v_task_round               integer;
    v_task_status              public.review_task_status;
    v_fields_to_correct        jsonb;
    v_profile_round            integer;
    v_status                   public.kyc_status;
    v_base_location            public.geometry;
    v_base_address             text;
    v_front_url                text;
    v_back_url                 text;
    v_key                      text;
    v_new_round                integer;
    v_backend_pid              integer := pg_catalog.pg_backend_pid();
    v_notification_id          uuid;
BEGIN
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION
            'AUTH_REQUIRED: Craftsman correction resubmission requires authentication';
    END IF;

    SELECT private.auth_user_role()
    INTO v_actor_role;

    IF v_actor_role IS DISTINCT FROM 'craftsman' THEN
        RAISE EXCEPTION
            'FORBIDDEN_ROLE: Only craftsmen can resubmit KYC corrections';
    END IF;

    IF p_review_task_id IS NULL THEN
        RAISE EXCEPTION
            'REVIEW_TASK_ID_REQUIRED: review task id must not be null';
    END IF;

    -- LOCK ORDER: craftsman_profiles -> craftsman_review_tasks.
    SELECT
        cp.kyc_status,
        cp.review_round,
        cp.base_location,
        cp.base_location_address,
        cp.national_id_front_url,
        cp.national_id_back_url
    INTO
        v_status,
        v_profile_round,
        v_base_location,
        v_base_address,
        v_front_url,
        v_back_url
    FROM public.craftsman_profiles cp
    WHERE cp.id = v_actor_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'CRAFTSMAN_NOT_FOUND: Craftsman profile does not exist';
    END IF;

    SELECT
        rt.craftsman_id,
        rt.review_round,
        rt.status,
        rt.fields_to_correct
    INTO
        v_task_craftsman_id,
        v_task_round,
        v_task_status,
        v_fields_to_correct
    FROM public.craftsman_review_tasks rt
    WHERE rt.id = p_review_task_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'REVIEW_TASK_NOT_FOUND: Review task % does not exist',
            p_review_task_id;
    END IF;

    IF v_task_craftsman_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION
            'REVIEW_TASK_NOT_OWNED: Review task does not belong to the authenticated craftsman';
    END IF;

    IF v_task_status <> 'PENDING' THEN
        -- A successful RESUBMIT may be retried after the client loses the
        -- response. Replay detection happens before the current KYC status
        -- gate because a later Admin decision may already have changed the
        -- profile. Replays return the original operation result and retry the
        -- durable notification enqueue if the first notification attempt
        -- failed. The fixed dedupe key keeps that retry idempotent.
        IF EXISTS (
            SELECT 1
            FROM public.audit_logs al
            WHERE al.entity_type = 'craftsman'
              AND al.entity_id = v_actor_id
              AND al.actor_id = v_actor_id
              AND al.action = 'KYC_CORRECTION_RESUBMITTED'
              AND al.payload ->> 'review_task_id' = p_review_task_id::text
        ) THEN
            SELECT (al.payload ->> 'new_review_round')::integer
            INTO v_new_round
            FROM public.audit_logs al
            WHERE al.entity_type = 'craftsman'
              AND al.entity_id = v_actor_id
              AND al.actor_id = v_actor_id
              AND al.action = 'KYC_CORRECTION_RESUBMITTED'
              AND al.payload ->> 'review_task_id' = p_review_task_id::text
            ORDER BY al.created_at DESC, al.id DESC
            LIMIT 1;

            IF v_new_round IS NULL THEN
                RAISE EXCEPTION
                    'AUDIT_STATE_ERROR: prior RESUBMIT audit for review task % has no new_review_round',
                    p_review_task_id;
            END IF;

            -- Use the canonical scalar notification primitive for both
            -- the existing-row and missing-row replay cases. Its established
            -- dedupe contract returns the existing notification id on replay
            -- and creates the row when the original enqueue did not persist it.
            BEGIN
                SELECT private.enqueue_notification(
                    v_actor_id,
                    'KYC_RESUBMITTED',
                    'تم استلام التصحيحات',
                    'تم استلام التصحيحات وإعادة إرسال طلبك للمراجعة.',
                    'craftsman:review:' || v_actor_id::text,
                    'KYC_CORRECTIONS_RESUBMITTED:' || v_actor_id::text || ':' || v_new_round::text,
                    pg_catalog.jsonb_build_object(
                        'craftsman_id', v_actor_id,
                        'review_task_id', p_review_task_id,
                        'review_round', v_new_round
                    )
                )
                INTO v_notification_id;
            EXCEPTION WHEN OTHERS THEN
                RAISE WARNING
                    'KYC_CORRECTION_RESUBMISSION_REPLAY_NOTIFICATION_FAILED craftsman=% sqlstate=% message=%',
                    v_actor_id,
                    SQLSTATE,
                    SQLERRM;
            END;

            RETURN pg_catalog.jsonb_build_object(
                'result', 'ok',
                'action', 'RESUBMIT_CORRECTION',
                'craftsman_id', v_actor_id,
                'review_task_id', p_review_task_id,
                'task_status', v_task_status,
                'status', v_status,
                'review_round', v_new_round,
                'current_review_round', v_profile_round,
                'notification_id', v_notification_id,
                'idempotent_replay', true
            );
        END IF;

        RAISE EXCEPTION
            'REVIEW_TASK_NOT_PENDING: Review task % is not PENDING',
            p_review_task_id;
    END IF;

    IF v_status <> 'PENDING_REVIEW' THEN
        RAISE EXCEPTION
            'INVALID_KYC_STATE: Corrections can only be resubmitted while status is PENDING_REVIEW (current=%)',
            v_status;
    END IF;

    IF v_task_round IS DISTINCT FROM v_profile_round THEN
        RAISE EXCEPTION
            'REVIEW_ROUND_MISMATCH: Review task round % does not match profile round %',
            v_task_round,
            v_profile_round;
    END IF;

    IF v_fields_to_correct IS NULL
       OR pg_catalog.jsonb_typeof(v_fields_to_correct) <> 'object'
       OR (
            pg_catalog.jsonb_typeof(v_fields_to_correct) = 'object'
            AND NOT EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_object_keys(v_fields_to_correct)
            )
          ) THEN
        RAISE EXCEPTION
            'INVALID_REVIEW_TASK: fields_to_correct must be a non-empty JSON object';
    END IF;

    -- Completion is based on the authoritative persisted profile state.
    -- A field counts as complete when its current canonical value is valid;
    -- an actual value change is not required because the product contract says
    -- the requested corrections must be completed, not necessarily changed.
    -- SAVE audits remain available for review history, but they are not used as
    -- an artificial prerequisite for resubmission.
    FOR v_key IN
        SELECT key
        FROM pg_catalog.jsonb_object_keys(v_fields_to_correct) AS key
    LOOP
        IF v_key NOT IN (
            'base_location',
            'base_location_address',
            'national_id_front_url',
            'national_id_back_url'
        ) THEN
            RAISE EXCEPTION
                'UNSUPPORTED_CORRECTION_FIELD: Requested field % is outside this correction workflow',
                v_key;
        END IF;
    END LOOP;

    -- Current persisted-value validation.
    IF v_fields_to_correct ? 'base_location'
       AND v_base_location IS NULL THEN
        RAISE EXCEPTION
            'CORRECTIONS_INCOMPLETE: base_location is still missing';
    END IF;

    IF v_fields_to_correct ? 'base_location_address'
       AND (
           v_base_address IS NULL
           OR pg_catalog.btrim(v_base_address) = ''
       ) THEN
        RAISE EXCEPTION
            'CORRECTIONS_INCOMPLETE: base_location_address is still blank';
    END IF;

    IF v_fields_to_correct ? 'national_id_front_url'
       AND (
           v_front_url IS NULL
           OR pg_catalog.btrim(v_front_url) = ''
       ) THEN
        RAISE EXCEPTION
            'CORRECTIONS_INCOMPLETE: national_id_front_url is still missing';
    END IF;

    IF v_fields_to_correct ? 'national_id_back_url'
       AND (
           v_back_url IS NULL
           OR pg_catalog.btrim(v_back_url) = ''
       ) THEN
        RAISE EXCEPTION
            'CORRECTIONS_INCOMPLETE: national_id_back_url is still missing';
    END IF;

    v_new_round := v_profile_round + 1;

    INSERT INTO private.craftsman_correction_write_contexts (
        backend_pid,
        actor_id,
        craftsman_id,
        review_task_id,
        operation
    ) VALUES (
        v_backend_pid,
        v_actor_id,
        v_actor_id,
        p_review_task_id,
        'RESUBMIT'
    );

    -- Status intentionally remains PENDING_REVIEW. Only the review round is
    -- advanced by the resubmission event.
    UPDATE public.craftsman_profiles
    SET review_round = v_new_round
    WHERE id = v_actor_id
      AND kyc_status = 'PENDING_REVIEW'
      AND review_round = v_profile_round;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'INTERNAL_CORRECTION_STATE_ERROR: Craftsman review_round could not advance safely';
    END IF;

    UPDATE public.craftsman_review_tasks
    SET
        status = 'RESOLVED',
        resolved_at = pg_catalog.clock_timestamp(),
        resolved_by = v_actor_id
    WHERE id = p_review_task_id
      AND craftsman_id = v_actor_id
      AND status = 'PENDING'
      AND review_round = v_profile_round;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'INTERNAL_CORRECTION_STATE_ERROR: Correction review task could not be resolved safely';
    END IF;

    DELETE FROM private.craftsman_correction_write_contexts
    WHERE backend_pid = v_backend_pid
      AND actor_id = v_actor_id
      AND craftsman_id = v_actor_id
      AND review_task_id = p_review_task_id
      AND operation = 'RESUBMIT';

    INSERT INTO public.audit_logs (
        actor_id,
        action,
        entity_type,
        entity_id,
        payload
    ) VALUES (
        v_actor_id,
        'KYC_CORRECTION_RESUBMITTED',
        'craftsman',
        v_actor_id,
        pg_catalog.jsonb_build_object(
            'review_task_id', p_review_task_id,
            'previous_review_round', v_profile_round,
            'new_review_round', v_new_round,
            'completed_fields', (
                SELECT pg_catalog.jsonb_agg(key ORDER BY key)
                FROM pg_catalog.jsonb_object_keys(v_fields_to_correct) AS key
            ),
            'saved_fields', (
                SELECT pg_catalog.jsonb_agg(DISTINCT field_name ORDER BY field_name)
                FROM public.audit_logs al
                CROSS JOIN LATERAL pg_catalog.jsonb_array_elements_text(
                    COALESCE(al.payload -> 'saved_fields', '[]'::jsonb)
                ) AS f(field_name)
                WHERE al.entity_type = 'craftsman'
                  AND al.entity_id = v_actor_id
                  AND al.actor_id = v_actor_id
                  AND al.action = 'KYC_CORRECTION_SAVED'
                  AND al.payload ->> 'review_task_id' = p_review_task_id::text
            ),
            'changed_fields', (
                SELECT pg_catalog.jsonb_agg(DISTINCT field_name ORDER BY field_name)
                FROM public.audit_logs al
                CROSS JOIN LATERAL pg_catalog.jsonb_array_elements_text(
                    COALESCE(al.payload -> 'changed_fields', '[]'::jsonb)
                ) AS f(field_name)
                WHERE al.entity_type = 'craftsman'
                  AND al.entity_id = v_actor_id
                  AND al.actor_id = v_actor_id
                  AND al.action = 'KYC_CORRECTION_SAVED'
                  AND al.payload ->> 'review_task_id' = p_review_task_id::text
            )
        )
    );

    -- The existing status trigger cannot emit a notification here because the
    -- status intentionally stays PENDING_REVIEW. Therefore enqueue the distinct
    -- resubmission receipt type KYC_RESUBMITTED. Notification failure does not
    -- roll back the
    -- authoritative correction transaction; it is isolated as an operational
    -- warning, matching the project's existing notification-failure pattern.
    BEGIN
        SELECT private.enqueue_notification(
            v_actor_id,
            'KYC_RESUBMITTED',
            'تم استلام التصحيحات',
            'تم استلام التصحيحات وإعادة إرسال طلبك للمراجعة.',
            'craftsman:review:' || v_actor_id::text,
            'KYC_CORRECTIONS_RESUBMITTED:' || v_actor_id::text || ':' || v_new_round::text,
            pg_catalog.jsonb_build_object(
                'craftsman_id', v_actor_id,
                'review_task_id', p_review_task_id,
                'review_round', v_new_round
            )
        )
        INTO v_notification_id;
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING
            'KYC_CORRECTION_RESUBMISSION_NOTIFICATION_FAILED craftsman=% sqlstate=% message=%',
            v_actor_id,
            SQLSTATE,
            SQLERRM;
    END;

    RETURN pg_catalog.jsonb_build_object(
        'result', 'ok',
        'action', 'RESUBMIT_CORRECTION',
        'craftsman_id', v_actor_id,
        'review_task_id', p_review_task_id,
        'task_status', 'RESOLVED',
        'status', 'PENDING_REVIEW',
        'previous_review_round', v_profile_round,
        'review_round', v_new_round,
        'notification_id', v_notification_id,
        'idempotent_replay', false
    );

END;
$function$;
REVOKE ALL ON FUNCTION public.resubmit_craftsman_correction(uuid)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resubmit_craftsman_correction(uuid)
TO authenticated;
COMMENT ON FUNCTION public.resubmit_craftsman_correction(uuid)
IS 'Canonical authenticated-craftsman correction RESUBMIT operation. Requires every requested field in the current review task to have a valid persisted value, then resolves the task, increments review_round, and leaves kyc_status at PENDING_REVIEW. SAVE audit rows preserve correction history but are not an artificial completion prerequisite.';
-- ============================================================================
-- 7. STRUCTURAL SELF-CHECK
-- ============================================================================
DO $verify$
DECLARE
    v_guard_src          text;
    v_guard_proconfig    text[];
    v_guard_secdef      boolean;
    v_save_src           text;
    v_save_proconfig     text[];
    v_save_secdef       boolean;
    v_resubmit_src       text;
    v_resubmit_proconfig text[];
    v_resubmit_secdef   boolean;
    v_fence_src          text;
    v_fence_proconfig    text[];
    v_fence_secdef      boolean;
    v_notification_def   text;
    v_enqueue_arg_names  text[];
BEGIN
    IF pg_catalog.to_regclass('private.craftsman_correction_write_contexts') IS NULL THEN
        RAISE EXCEPTION
            'SCHEMA_ERROR: correction write context table is missing';
    END IF;

    SELECT
        p.prosrc,
        p.proconfig,
        p.prosecdef
    INTO
        v_fence_src,
        v_fence_proconfig,
        v_fence_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.enforce_admin_kyc_write_fence()'::regprocedure;

    IF v_fence_src IS NULL
       OR v_fence_secdef IS NOT TRUE
       OR NOT EXISTS (
            SELECT 1 FROM unnest(v_fence_proconfig) AS cfg
            WHERE cfg IN ('search_path=', 'search_path=""')
       )
       OR position('admin_kyc_write_contexts' IN v_fence_src) = 0
       OR position('NEW.kyc_status IS DISTINCT FROM OLD.kyc_status' IN v_fence_src) = 0
    THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: Admin KYC write-fence postcondition is invalid';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        WHERE tg.tgrelid = 'public.craftsman_profiles'::regclass
          AND tg.tgname = 'trg_admin_kyc_write_fence'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: Admin KYC write-fence trigger is missing after migration';
    END IF;

    SELECT
        p.prosrc,
        p.proconfig,
        p.prosecdef
    INTO
        v_guard_src,
        v_guard_proconfig,
        v_guard_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.guard_craftsman_client_update()'::regprocedure;

    IF v_guard_src IS NULL
       OR v_guard_secdef IS NOT TRUE
       OR NOT EXISTS (
            SELECT 1 FROM unnest(v_guard_proconfig) AS cfg
            WHERE cfg IN ('search_path=', 'search_path=""')
       )
       OR position('craftsman_correction_write_contexts' IN v_guard_src) = 0
       OR position('Correction SAVE cannot change specialty' IN v_guard_src) = 0
       OR position('Correction RESUBMIT may only increment review_round by one' IN v_guard_src) = 0
       OR position('OLD.kyc_status = ''PENDING_REVIEW''' IN v_guard_src) = 0
       OR position('OLD.kyc_status = ''REJECTED''' IN v_guard_src) = 0
       OR position('OLD.kyc_status = ''APPROVED''' IN v_guard_src) = 0
       OR position('OLD.kyc_status = ''SUSPENDED''' IN v_guard_src) = 0
       OR position('pg_catalog.encode(' IN v_guard_src) = 0
       OR position('public.ST_AsEWKB(NEW.base_location)' IN v_guard_src) = 0
       OR position('public.ST_AsEWKB(OLD.base_location)' IN v_guard_src) = 0
    THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: correction-aware craftsman client guard contract is incomplete';
    END IF;

    IF position('NEW.base_location IS DISTINCT FROM OLD.base_location' IN v_guard_src) > 0 THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: guard contains unsafe raw geometry comparison';
    END IF;

    SELECT
        p.prosrc,
        p.proconfig,
        p.prosecdef
    INTO
        v_save_src,
        v_save_proconfig,
        v_save_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.save_craftsman_correction(uuid,jsonb)'::regprocedure;

    SELECT
        p.prosrc,
        p.proconfig,
        p.prosecdef
    INTO
        v_resubmit_src,
        v_resubmit_proconfig,
        v_resubmit_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.resubmit_craftsman_correction(uuid)'::regprocedure;

    IF v_save_src IS NULL
       OR v_resubmit_src IS NULL
       OR v_save_secdef IS NOT TRUE
       OR v_resubmit_secdef IS NOT TRUE
       OR NOT EXISTS (
            SELECT 1 FROM unnest(v_save_proconfig) AS cfg
            WHERE cfg IN ('search_path=', 'search_path=""')
       )
       OR NOT EXISTS (
            SELECT 1 FROM unnest(v_resubmit_proconfig) AS cfg
            WHERE cfg IN ('search_path=', 'search_path=""')
       )
    THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: correction RPC security/search_path contract is invalid';
    END IF;

    IF position('RESUBMIT_CORRECTION' IN v_save_src) > 0
       OR position('v_notification_id' IN v_save_src) > 0
       OR position('jsonb_object_length' IN v_save_src) > 0
       OR position('FIELD_NOT_REQUESTED' IN v_save_src) = 0
       OR position('KYC_CORRECTION_SAVED' IN v_save_src) = 0
       OR position('change_evidence' IN v_save_src) = 0
       OR position('v_replay_evidence' IN v_save_src) = 0
       OR position('SELECT latest.id' IN v_save_src) = 0
       OR position('jsonb_array_elements_text' IN v_save_src) = 0
       OR position('ORDER BY latest.created_at DESC, latest.id DESC' IN v_save_src) = 0
       OR position('''idempotent_replay'', true' IN v_save_src) = 0
       OR position('''idempotent_replay'', false' IN v_save_src) = 0
       OR position('pg_catalog.encode(' IN v_save_src) = 0
       OR position('public.ST_AsEWKB(v_new_location)' IN v_save_src) = 0
       OR position('public.ST_AsEWKB(v_old_location)' IN v_save_src) = 0
    THEN
        RAISE EXCEPTION
            'SAVE_CONTRACT_ERROR: SAVE RPC does not enforce the expected allow-list/evidence/geometry contract';
    END IF;

    IF position('KYC_CORRECTION_RESUBMITTED' IN v_resubmit_src) = 0
       OR position('KYC_RESUBMITTED' IN v_resubmit_src) = 0
       OR position('CORRECTION_REQUIRED' IN v_resubmit_src) > 0
       OR position('idempotent_replay' IN v_resubmit_src) = 0
       OR position('CORRECTIONS_INCOMPLETE' IN v_resubmit_src) = 0
       OR position('UPDATE public.craftsman_review_tasks' IN v_resubmit_src) = 0
       OR position('status = ''RESOLVED''' IN v_resubmit_src) = 0
       OR position('review_round = v_new_round' IN v_resubmit_src) = 0
       OR position('PENDING_REVIEW' IN v_resubmit_src) = 0
       OR position('jsonb_object_length' IN v_resubmit_src) > 0
       OR position('FROM public.notifications n' IN v_resubmit_src) > 0
       OR position('private.enqueue_notification(' IN v_resubmit_src) = 0
    THEN
        RAISE EXCEPTION
            'RESUBMIT_CONTRACT_ERROR: RESUBMIT RPC does not enforce the expected task/round/notification contract';
    END IF;

    SELECT pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_notification_def
    FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'public.notifications'::regclass
      AND c.conname = 'notifications_type_known';

    IF v_notification_def IS NULL
       OR position('MATCH_CREATED' IN v_notification_def) = 0
       OR position('JOB_EXPIRED' IN v_notification_def) = 0
       OR position('JOB_AVAILABLE' IN v_notification_def) = 0
       OR position('KYC_SUBMITTED' IN v_notification_def) = 0
       OR position('KYC_REJECTED' IN v_notification_def) = 0
       OR position('KYC_APPROVED' IN v_notification_def) = 0
       OR position('KYC_SUSPENDED' IN v_notification_def) = 0
       OR position('CORRECTION_REQUIRED' IN v_notification_def) = 0
       OR position('KYC_RESUBMITTED' IN v_notification_def) = 0
    THEN
        RAISE EXCEPTION
            'NOTIFICATION_CONTRACT_ERROR: notifications_type_known must preserve the current allow-list and add KYC_RESUBMITTED';
    END IF;

    IF pg_catalog.to_regprocedure(
        'private.enqueue_notification(uuid,text,text,text,text,text,jsonb)'
    ) IS NULL THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: canonical scalar notification enqueue primitive is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.enqueue_notification(uuid,text,text,text,text,text,jsonb)'::regprocedure
          AND p.prosecdef
          AND EXISTS (
              SELECT 1
              FROM unnest(p.proconfig) AS cfg
              WHERE cfg IN ('search_path=', 'search_path=""')
          )
    ) THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: canonical scalar notification enqueue primitive security contract is invalid';
    END IF;

    IF pg_catalog.has_function_privilege('authenticated', 'private.enqueue_notification(uuid,text,text,text,text,text,jsonb)', 'EXECUTE')
       OR pg_catalog.has_function_privilege('anon', 'private.enqueue_notification(uuid,text,text,text,text,text,jsonb)', 'EXECUTE')
    THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: canonical scalar notification enqueue primitive must not be reachable by client roles';
    END IF;

    SELECT p.proargnames
    INTO v_enqueue_arg_names
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.enqueue_notification(uuid,text,text,text,text,text,jsonb)'::regprocedure;

    IF pg_catalog.pg_get_function_result(
            'private.enqueue_notification(uuid,text,text,text,text,text,jsonb)'::regprocedure
       ) IS DISTINCT FROM 'uuid'
       OR v_enqueue_arg_names IS DISTINCT FROM ARRAY[
            'p_user_id',
            'p_notification_type',
            'p_title',
            'p_body',
            'p_deep_link',
            'p_dedupe_key',
            'p_payload'
       ]::text[]
    THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: canonical scalar notification enqueue primitive signature drift detected';
    END IF;

    IF private.critical_push_notification_types() IS NULL
       OR 'KYC_RESUBMITTED' = ANY (private.critical_push_notification_types())
    THEN
        RAISE EXCEPTION
            'NOTIFICATION_CONTRACT_ERROR: KYC_RESUBMITTED must remain in-app-only and must not be in critical_push_notification_types()';
    END IF;

    IF pg_catalog.has_table_privilege('authenticated', 'private.admin_kyc_write_contexts', 'SELECT')
       OR pg_catalog.has_table_privilege('authenticated', 'private.admin_kyc_write_contexts', 'INSERT')
       OR pg_catalog.has_table_privilege('authenticated', 'private.admin_kyc_write_contexts', 'UPDATE')
       OR pg_catalog.has_table_privilege('authenticated', 'private.admin_kyc_write_contexts', 'DELETE')
       OR pg_catalog.has_table_privilege('anon', 'private.admin_kyc_write_contexts', 'SELECT')
       OR pg_catalog.has_table_privilege('anon', 'private.admin_kyc_write_contexts', 'INSERT')
       OR pg_catalog.has_table_privilege('anon', 'private.admin_kyc_write_contexts', 'UPDATE')
       OR pg_catalog.has_table_privilege('anon', 'private.admin_kyc_write_contexts', 'DELETE')
       OR pg_catalog.has_table_privilege('service_role', 'private.admin_kyc_write_contexts', 'SELECT')
       OR pg_catalog.has_table_privilege('service_role', 'private.admin_kyc_write_contexts', 'INSERT')
       OR pg_catalog.has_table_privilege('service_role', 'private.admin_kyc_write_contexts', 'UPDATE')
       OR pg_catalog.has_table_privilege('service_role', 'private.admin_kyc_write_contexts', 'DELETE')
    THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: Admin KYC write context table must remain server-only';
    END IF;

    IF EXISTS (
        SELECT 1 FROM private.admin_kyc_write_contexts
    ) THEN
        RAISE EXCEPTION
            'STATE_ERROR: Admin KYC write context table must be empty after migration';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'authenticated',
        'public.save_craftsman_correction(uuid,jsonb)',
        'EXECUTE'
    )
    OR pg_catalog.has_function_privilege(
        'anon',
        'public.save_craftsman_correction(uuid,jsonb)',
        'EXECUTE'
    )
    OR pg_catalog.has_function_privilege(
        'service_role',
        'public.save_craftsman_correction(uuid,jsonb)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: SAVE RPC execute boundary is incorrect';
    END IF;

    IF NOT pg_catalog.has_function_privilege(
        'authenticated',
        'public.resubmit_craftsman_correction(uuid)',
        'EXECUTE'
    )
    OR pg_catalog.has_function_privilege(
        'anon',
        'public.resubmit_craftsman_correction(uuid)',
        'EXECUTE'
    )
    OR pg_catalog.has_function_privilege(
        'service_role',
        'public.resubmit_craftsman_correction(uuid)',
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: RESUBMIT RPC execute boundary is incorrect';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger tg
        WHERE tg.tgrelid = 'public.craftsman_review_tasks'::regclass
          AND tg.tgname = 'trg_review_tasks_correction_field_contract'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION
            'TRIGGER_ERROR: correction-task field contract trigger is missing';
    END IF;

    IF pg_catalog.has_table_privilege(
        'authenticated',
        'private.craftsman_correction_write_contexts',
        'SELECT,INSERT,UPDATE,DELETE'
    )
    OR pg_catalog.has_table_privilege(
        'anon',
        'private.craftsman_correction_write_contexts',
        'SELECT,INSERT,UPDATE,DELETE'
    )
    OR pg_catalog.has_table_privilege(
        'service_role',
        'private.craftsman_correction_write_contexts',
        'SELECT,INSERT,UPDATE,DELETE'
    ) THEN
        RAISE EXCEPTION
            'PRIVILEGE_ERROR: correction write context table must remain server-only';
    END IF;

    IF EXISTS (
        SELECT 1 FROM private.craftsman_correction_write_contexts
    ) THEN
        RAISE EXCEPTION
            'STATE_ERROR: correction write context table must be empty after migration setup';
    END IF;

    RAISE NOTICE 'CRAFTSMAN CORRECTION WORKFLOW V1.9.1 STRUCTURAL SELF-CHECK PASSED';
END;
$verify$;
COMMIT;
-- ============================================================================
-- VERIFICATION RECORD — V1.9.1 PRODUCTION-BOUND CANDIDATE
-- ============================================================================
-- Documentation only. No executable migration statements are added by this
-- section. Runtime tests were executed separately against the local Docker Lab
-- database `makers_lab` on 2026-10-03 and are recorded here so the artifact
-- carries its actual verification boundary forward.
--
-- APPLICATION / STRUCTURAL GATE
--   * Local Docker migration application                         PASSED
--   * Preflight dependency checks                                 PASSED
--   * Structural self-check                                      PASSED
--   * Post-commit object/state checks                             PASSED
--   * Supabase CLI `db push --dry-run` against Production         PASSED
--     - exactly one pending migration identified
--     - no Production mutation occurred during dry-run
--
-- CORE SAVE / RESUBMIT BEHAVIOR
--   * Authenticated craftsman SAVE                                PASSED
--   * Identical SAVE replay / no duplicate audit                  PASSED
--   * SAVE cross-account ownership rejection                      PASSED
--   * SAVE role / privilege matrix                                PASSED
--   * SAVE terminal Admin-decision protection                     PASSED
--   * RESUBMIT happy path / task resolution                       PASSED
--   * RESUBMIT idempotent replay                                  PASSED
--   * RESUBMIT without SAVE when persisted requested value valid   PASSED
--   * RESUBMIT replay after later Admin APPROVE                    PASSED
--   * RESUBMIT cross-account ownership rejection                  PASSED
--   * RESUBMIT role / privilege matrix                            PASSED
--   * RESUBMIT terminal-state protection                          PASSED
--   * Concurrent RESUBMIT consistency                             PASSED
--
-- TASK-CONTRACT / AUTHORIZATION
--   * Correction-task INSERT: unsupported field                   PASSED
--   * Correction-task INSERT: blank reason                        PASSED
--   * Correction-task INSERT: numeric/non-string reason           PASSED
--   * Correction-task INSERT: empty object                        PASSED
--   * Correction-task UPDATE trigger branch: unsupported field    PASSED
--   * Correction-task UPDATE trigger branch: blank reason         PASSED
--   * Direct authenticated task tampering boundary                PASSED
--   * Correction write-context fabrication/read                   PASSED
--   * Admin terminal protection for stale SAVE/RESUBMIT           PASSED
--
-- GEOMETRY VALIDATION MATRIX
--   * Missing latitude                                            PASSED
--   * Missing longitude                                           PASSED
--   * Non-numeric latitude                                        PASSED
--   * Extra geometry key                                          PASSED
--   * Latitude below -90                                          PASSED
--   * Latitude above 90                                           PASSED
--   * Longitude below -180                                        PASSED
--   * Longitude above 180                                         PASSED
--   * Extreme numeric exponent                                    PASSED
--   * Lower legal boundary (-90, -180)                            PASSED
--   * Upper legal boundary (90, 180)                              PASSED
--
-- NOTIFICATION / AUDIT / RETRY SAFETY
--   * KYC_RESUBMITTED in-app-only push exclusion                  PASSED
--   * Notification dedupe on RESUBMIT replay                      PASSED
--   * Missing-notification recovery from existing RESUBMIT audit  PASSED
--   * Recovery did not create duplicate RESUBMIT audit             PASSED
--   * audit_logs append-only behavior respected                    PASSED
--
-- CONCURRENCY / RECOVERY NOTES
--   * Concurrent SAVE consistency                                 PASSED
--   * Concurrent RESUBMIT consistency                             PASSED
--   * True REQUEST_CORRECTION race / single pending task           PASSED
--   * Notification recovery recreated one notification only       PASSED
--
-- SCHEMA / FIXTURE BOUNDARY
--   * CORRECTIONS_INCOMPLETE runtime path was NOT independently
--     demonstrated because the current craftsman_submission_readiness
--     constraint prevents constructing the required invalid non-DRAFT fixture
--     through a normal schema state. This is a source/constraint boundary,
--     not a migration failure, and no production invariant was intentionally
--     broken to manufacture the case.
--   * Rejected-profile correction, primary craft correction,
--     craftsman_services / craftsman_work_areas correction semantics,
--     KYC Storage, profile photo, new draft-data table, and generic
--     idempotency-table behavior remain explicitly OUT OF SCOPE for v1.9.1.
--
-- PRODUCTION READ-ONLY PRE-APPLICATION SNAPSHOT — 2026-10-03
--   * Production project: `makers`
--   * Applied migration versions observed:
--       20261001113245_broadcast_discovery_alignment_v3_14_1
--       20261002010000_admin_kyc_review_lifecycle_v3_15_8_PRODUCTION_READY
--   * Current v1.9.1 correction RPCs observed before application:
--       save_craftsman_correction(uuid,jsonb)                  ABSENT
--       resubmit_craftsman_correction(uuid)                    ABSENT
--   * private.craftsman_correction_write_contexts               ABSENT
--   * private.admin_kyc_write_contexts                            PRESENT
--   * Existing PENDING correction tasks                              0
--   * Existing PENDING correction tasks with invalid supported-field
--     contract                                                          0
--   * private.enqueue_notification(uuid,text,text,text,text,text,jsonb)
--     signature                                                          PRESENT
--   * KYC_RESUBMITTED in critical_push_notification_types()           ABSENT
--
-- PRODUCTION APPLICATION GATE
--   * This artifact is NOT a statement that Production has already been
--     modified or verified post-application.
--   * Re-run the relevant Production READ-ONLY inspection immediately before
--     manual application if any material Production drift occurs after this
--     record was captured.
--   * Apply through the established Supabase migration workflow (`supabase
--     db push`), not by pasting the file into a generic SQL editor. This artifact
--     is written as SQL for the Supabase migration runner.
--   * Repeat-safety classification:
--       REPEAT PREVENTED BY THE ACTUAL MIGRATION-APPLICATION MECHANISM.
--     The established Supabase migration history is the deployment boundary;
--     the migration also contains preflight guards that reject an already
--     installed correction workflow state.
--
-- END OF VERIFICATION RECORD
-- ============================================================================

-- ============================================================================
-- END — PRODUCTION-BOUND CANDIDATE — V1.9.1
-- ============================================================================