BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
-- ============================================================================
-- 0. BASELINE / DRIFT GATES
-- ============================================================================
DO $preflight$
DECLARE
    v_hash text;
    v_len integer;
    v_policy_count integer;
    v_policy_signature text;
    v_impacted_policy_count integer;
    v_impacted_policy_signature text;
    v_impacted_table_count integer;
    v_impacted_table_signature text;
BEGIN
    IF to_regclass('public.profiles') IS NULL THEN
        RAISE EXCEPTION 'SCHEMA_ERROR: public.profiles is missing';
    END IF;

    IF to_regclass('public.audit_logs') IS NULL THEN
        RAISE EXCEPTION 'SCHEMA_ERROR: public.audit_logs is missing';
    END IF;

    IF to_regclass('auth.users') IS NULL THEN
        RAISE EXCEPTION 'SCHEMA_ERROR: auth.users is missing';
    END IF;

    IF to_regclass('auth.mfa_factors') IS NULL THEN
        RAISE EXCEPTION 'SCHEMA_ERROR: auth.mfa_factors is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.auth_is_admin()'::regprocedure
          AND p.prosecdef IS TRUE
    ) THEN
        RAISE EXCEPTION
            'FUNCTION_ERROR: existing private.auth_is_admin() SECURITY DEFINER contract is missing';
    END IF;

    -- Pin semantic source content independent of CRLF/CR/LF transport differences.
    -- This changes only line-ending representation, not SQL/token content.
    SELECT pg_catalog.md5(pg_catalog.replace(pg_catalog.replace(p.prosrc, E'\r\n', E'\n'), E'\r', E'\n')), pg_catalog.length(pg_catalog.replace(pg_catalog.replace(p.prosrc, E'\r\n', E'\n'), E'\r', E'\n'))
      INTO v_hash, v_len
      FROM pg_catalog.pg_proc p
     WHERE p.oid = 'private.auth_is_admin()'::regprocedure;
    IF v_hash IS DISTINCT FROM '2e4be38a3eff44d902d1030ab81fe339'
       OR v_len IS DISTINCT FROM 133 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: private.auth_is_admin() canonical hash=% len=%', v_hash, v_len;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.auth_is_admin()'::regprocedure
          AND p.prosecdef IS TRUE
          AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          AND EXISTS (
              SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) c
              WHERE c IN ('search_path=', 'search_path=""')
          )
    ) THEN
        RAISE EXCEPTION
            'SECURITY_DRIFT: private.auth_is_admin() owner/SECURITY DEFINER/empty search_path differs from pinned baseline';
    END IF;

    IF NOT has_function_privilege('authenticated', 'private.auth_is_admin()', 'EXECUTE')
       OR has_function_privilege('anon', 'private.auth_is_admin()', 'EXECUTE')
       OR has_function_privilege('service_role', 'private.auth_is_admin()', 'EXECUTE')
       OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_proc p
           WHERE p.oid = 'private.auth_is_admin()'::regprocedure
             AND p.proacl::text = '{postgres=X/postgres,authenticated=X/postgres}'
       ) THEN
        RAISE EXCEPTION
            'ACL_DRIFT: private.auth_is_admin() ACL differs from the pinned Production ACL';
    END IF;

    SELECT pg_catalog.md5(pg_catalog.replace(pg_catalog.replace(p.prosrc, E'\r\n', E'\n'), E'\r', E'\n')), pg_catalog.length(pg_catalog.replace(pg_catalog.replace(p.prosrc, E'\r\n', E'\n'), E'\r', E'\n'))
      INTO v_hash, v_len
      FROM pg_catalog.pg_proc p
     WHERE p.oid = 'private.auth_user_role()'::regprocedure;
    IF v_hash IS DISTINCT FROM '9fd8c02d087f28895d8bd41691a0cb2f'
       OR v_len IS DISTINCT FROM 69 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: private.auth_user_role() canonical hash=% len=%', v_hash, v_len;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.auth_user_role()'::regprocedure
          AND p.prosecdef IS TRUE
          AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          AND EXISTS (
              SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) c
              WHERE c IN ('search_path=', 'search_path=""')
          )
    ) THEN
        RAISE EXCEPTION
            'SECURITY_DRIFT: private.auth_user_role() owner/SECURITY DEFINER/empty search_path differs from pinned baseline';
    END IF;

    IF NOT has_function_privilege('authenticated', 'private.auth_user_role()', 'EXECUTE')
       OR has_function_privilege('anon', 'private.auth_user_role()', 'EXECUTE')
       OR has_function_privilege('service_role', 'private.auth_user_role()', 'EXECUTE')
       OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_proc p
           WHERE p.oid = 'private.auth_user_role()'::regprocedure
             AND p.proacl::text = '{postgres=X/postgres,authenticated=X/postgres}'
       ) THEN
        RAISE EXCEPTION
            'ACL_DRIFT: private.auth_user_role() ACL differs from the pinned Production ACL';
    END IF;

    IF pg_catalog.to_regtype('public.user_role') IS NULL THEN
        RAISE EXCEPTION 'SCHEMA_ERROR: public.user_role enum is missing';
    END IF;

    -- The new dedicated-identity guard must be absent in the pinned baseline.
    -- Do not replace or silently adopt an object with the same name.
    IF pg_catalog.to_regprocedure('private.block_admin_profile_insert()') IS NOT NULL
       OR EXISTS (
           SELECT 1 FROM pg_catalog.pg_trigger t
           WHERE t.tgrelid = 'public.profiles'::regclass
             AND t.tgname = 'trg_profiles_block_admin_identity_insert'
             AND NOT t.tgisinternal
       ) THEN
        RAISE EXCEPTION
            'SCHEMA_DRIFT: dedicated Admin profile-insert guard objects already exist; reconcile them explicitly';
    END IF;

    SELECT count(*) INTO v_policy_count
      FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND (COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) ILIKE '%auth_is_admin%';

    SELECT md5(string_agg(
               concat_ws('|', schemaname, tablename, policyname,
                         COALESCE(qual, ''), COALESCE(with_check, '')),
               E'\n' ORDER BY schemaname, tablename, policyname))
      INTO v_policy_signature
      FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND (COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) ILIKE '%auth_is_admin%';

    IF v_policy_count IS DISTINCT FROM 28
       OR v_policy_signature IS DISTINCT FROM 'ad54fb1eba864dc1fcb76ec177e4f87b' THEN
        RAISE EXCEPTION
            'DEPENDENCY_DRIFT: expected 28 public Admin-helper policies with signature ad54fb1eba864dc1fcb76ec177e4f87b; found count=% signature=%',
            v_policy_count, v_policy_signature;
    END IF;

    -- Pin every policy (not only Admin-helper policies) on every table whose
    -- policies call auth_is_admin(). This detects an added permissive policy
    -- that could widen access without mentioning auth_is_admin(). The tuple
    -- includes policy command, roles, permissive/restrictive mode, USING,
    -- WITH CHECK, and table RLS/force-RLS flags.
    WITH helper_tables AS (
        SELECT DISTINCT schemaname, tablename
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND (COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) ILIKE '%auth_is_admin%'
    ), all_impacted_policies AS (
        SELECT p.schemaname, p.tablename, p.policyname, p.permissive,
               array_to_string(p.roles, ',') AS roles, p.cmd,
               COALESCE(p.qual, '') AS qual,
               COALESCE(p.with_check, '') AS with_check,
               c.relrowsecurity, c.relforcerowsecurity
        FROM pg_catalog.pg_policies p
        JOIN helper_tables h
          ON h.schemaname = p.schemaname AND h.tablename = p.tablename
        JOIN pg_catalog.pg_class c
          ON c.oid = pg_catalog.to_regclass(format('%I.%I', p.schemaname, p.tablename))
    )
    SELECT count(*), md5(string_agg(
        concat_ws('|', schemaname, tablename, policyname, permissive, roles,
                  cmd, qual, with_check, relrowsecurity::text, relforcerowsecurity::text),
        E'\n' ORDER BY schemaname, tablename, policyname))
    INTO v_impacted_policy_count, v_impacted_policy_signature
    FROM all_impacted_policies;

    IF v_impacted_policy_count IS DISTINCT FROM 42
       OR v_impacted_policy_signature IS DISTINCT FROM 'a0b2420150805e77d2606600c3dcf30a' THEN
        RAISE EXCEPTION
            'DEPENDENCY_DRIFT: expected 42 total policies across Admin-helper tables; found count=% signature=%',
            v_impacted_policy_count, v_impacted_policy_signature;
    END IF;

    WITH helper_tables AS (
        SELECT DISTINCT schemaname, tablename
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND (COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) ILIKE '%auth_is_admin%'
    ), affected_tables AS (
        SELECT h.schemaname, h.tablename, c.relrowsecurity, c.relforcerowsecurity
        FROM helper_tables h
        JOIN pg_catalog.pg_class c
          ON c.oid = pg_catalog.to_regclass(format('%I.%I', h.schemaname, h.tablename))
    )
    SELECT count(*), md5(string_agg(
        concat_ws('|', schemaname, tablename, relrowsecurity::text, relforcerowsecurity::text),
        E'\n' ORDER BY schemaname, tablename))
    INTO v_impacted_table_count, v_impacted_table_signature
    FROM affected_tables;

    IF v_impacted_table_count IS DISTINCT FROM 22
       OR v_impacted_table_signature IS DISTINCT FROM '1e58728cfee06d80abb67f9c13cef1ab' THEN
        RAISE EXCEPTION
            'RLS_MODE_DRIFT: expected 22 affected tables with pinned RLS mode; found count=% signature=%',
            v_impacted_table_count, v_impacted_table_signature;
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND ((COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) ILIKE '%role%admin%')
    ) THEN
        RAISE EXCEPTION
            'AUTHORITY_DRIFT: public RLS policy directly references an Admin role expression outside the pinned helper boundary';
    END IF;

    -- Pin actor-FK identity semantics and referential actions before replacing
    -- them. The six columns are generic actor/audit fields; participant/owner
    -- FKs are deliberately outside this migration.

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.audit_logs'::regclass
          AND c.conname = 'audit_logs_actor_id_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'public.profiles'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.audit_logs'::regclass AND a.attname = 'actor_id' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.profiles'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'FK_DRIFT: public.audit_logs.actor_id constraint audit_logs_actor_id_fkey does not match pinned profile-FK actions/shape';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.craftsman_review_tasks'::regclass
          AND c.conname = 'craftsman_review_tasks_resolved_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'public.profiles'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.craftsman_review_tasks'::regclass AND a.attname = 'resolved_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.profiles'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'FK_DRIFT: public.craftsman_review_tasks.resolved_by constraint craftsman_review_tasks_resolved_by_fkey does not match pinned profile-FK actions/shape';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.craftsman_specialty_change_requests'::regclass
          AND c.conname = 'craftsman_specialty_change_requests_reviewed_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'public.profiles'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.craftsman_specialty_change_requests'::regclass AND a.attname = 'reviewed_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.profiles'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'FK_DRIFT: public.craftsman_specialty_change_requests.reviewed_by constraint craftsman_specialty_change_requests_reviewed_by_fkey does not match pinned profile-FK actions/shape';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.platform_settings'::regclass
          AND c.conname = 'platform_settings_updated_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'public.profiles'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.platform_settings'::regclass AND a.attname = 'updated_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.profiles'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'FK_DRIFT: public.platform_settings.updated_by constraint platform_settings_updated_by_fkey does not match pinned profile-FK actions/shape';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.reviews'::regclass
          AND c.conname = 'reviews_moderated_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'public.profiles'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.reviews'::regclass AND a.attname = 'moderated_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.profiles'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'FK_DRIFT: public.reviews.moderated_by constraint reviews_moderated_by_fkey does not match pinned profile-FK actions/shape';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.service_suggestions'::regclass
          AND c.conname = 'service_suggestions_reviewed_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'public.profiles'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.service_suggestions'::regclass AND a.attname = 'reviewed_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.profiles'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'FK_DRIFT: public.service_suggestions.reviewed_by constraint service_suggestions_reviewed_by_fkey does not match pinned profile-FK actions/shape';
    END IF;

    -- Do not silently reinterpret any currently provisioned legacy Admin.
    IF EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE role = 'admin'
    ) THEN
        RAISE EXCEPTION
            'ADMIN_MIGRATION_BLOCKED: legacy profiles.role=admin rows exist; reconcile them explicitly before installing the dedicated Admin identity boundary';
    END IF;

    -- Actor columns being generalized must already contain valid Auth user IDs.
    IF EXISTS (
        SELECT 1
        FROM public.audit_logs a
        LEFT JOIN auth.users u ON u.id = a.actor_id
        WHERE a.actor_id IS NOT NULL
          AND u.id IS NULL
    ) THEN
        RAISE EXCEPTION 'DATA_ERROR: audit_logs.actor_id contains an ID absent from auth.users';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.craftsman_review_tasks t
        LEFT JOIN auth.users u ON u.id = t.resolved_by
        WHERE t.resolved_by IS NOT NULL
          AND u.id IS NULL
    ) THEN
        RAISE EXCEPTION 'DATA_ERROR: craftsman_review_tasks.resolved_by contains an ID absent from auth.users';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.craftsman_specialty_change_requests r
        LEFT JOIN auth.users u ON u.id = r.reviewed_by
        WHERE r.reviewed_by IS NOT NULL
          AND u.id IS NULL
    ) THEN
        RAISE EXCEPTION 'DATA_ERROR: craftsman_specialty_change_requests.reviewed_by contains an ID absent from auth.users';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.platform_settings s
        LEFT JOIN auth.users u ON u.id = s.updated_by
        WHERE s.updated_by IS NOT NULL
          AND u.id IS NULL
    ) THEN
        RAISE EXCEPTION 'DATA_ERROR: platform_settings.updated_by contains an ID absent from auth.users';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.reviews r
        LEFT JOIN auth.users u ON u.id = r.moderated_by
        WHERE r.moderated_by IS NOT NULL
          AND u.id IS NULL
    ) THEN
        RAISE EXCEPTION 'DATA_ERROR: reviews.moderated_by contains an ID absent from auth.users';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.service_suggestions s
        LEFT JOIN auth.users u ON u.id = s.reviewed_by
        WHERE s.reviewed_by IS NOT NULL
          AND u.id IS NULL
    ) THEN
        RAISE EXCEPTION 'DATA_ERROR: service_suggestions.reviewed_by contains an ID absent from auth.users';
    END IF;
END;
$preflight$;
-- ============================================================================
-- 1. DEDICATED ADMIN MEMBERSHIP BOUNDARY
-- ============================================================================
DO $admin_table_guard$
BEGIN
    IF to_regclass('private.admin_accounts') IS NOT NULL THEN
        RAISE EXCEPTION
            'SCHEMA_DRIFT: private.admin_accounts already exists; reconcile it explicitly instead of silently reusing it';
    END IF;
END;
$admin_table_guard$;
CREATE TABLE private.admin_accounts (
    auth_user_id       uuid PRIMARY KEY,
    is_active          boolean NOT NULL DEFAULT true,
    disabled_at        timestamptz,
    disabled_reason    text,
    created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT admin_accounts_auth_user_fk
        FOREIGN KEY (auth_user_id)
        REFERENCES auth.users(id)
        ON DELETE CASCADE,
    CONSTRAINT admin_accounts_disabled_state_chk
        CHECK (
            (is_active = true
             AND disabled_at IS NULL
             AND disabled_reason IS NULL)
            OR
            (is_active = false
             AND disabled_at IS NOT NULL
             AND disabled_reason IS NOT NULL
             AND btrim(disabled_reason) <> '')
        )
);
ALTER TABLE private.admin_accounts OWNER TO postgres;
REVOKE ALL ON TABLE private.admin_accounts
FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE private.admin_accounts IS
'Authoritative application Admin membership. Admin identity is separate from public.profiles. Rows are provisioned only through a trusted operation. Effective Admin authorization additionally requires an AAL2 session with a verified MFA factor.';
-- Enforce the separation for the full lifecycle, not only at bootstrap time.
-- profiles_insert_own permits a user to create a customer/craftsman profile;
-- without this trigger a dedicated Admin Auth identity could later create such
-- a row and invoke the existing AFTER INSERT wallet-creation trigger.
CREATE OR REPLACE FUNCTION private.block_admin_profile_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM private.admin_accounts a
        WHERE a.auth_user_id = NEW.id
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'ADMIN_IDENTITY_PROFILE_FORBIDDEN: dedicated Admin Auth identities cannot create public.profiles rows';
    END IF;

    RETURN NEW;
END;
$$;
ALTER FUNCTION private.block_admin_profile_insert() OWNER TO postgres;
CREATE TRIGGER trg_profiles_block_admin_identity_insert
BEFORE INSERT ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION private.block_admin_profile_insert();
REVOKE ALL ON FUNCTION private.block_admin_profile_insert()
FROM PUBLIC, anon, authenticated, service_role;
-- ============================================================================
-- 2. AUTHORIZATION BRIDGE
-- ============================================================================
-- Preserve the existing function signature so all current RLS/policy/function
-- call-sites continue to use the same boundary. Only the source of truth for
-- Admin membership changes.
CREATE OR REPLACE FUNCTION private.auth_is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM private.admin_accounts a
        WHERE a.auth_user_id = auth.uid()
          AND a.is_active = true
          AND COALESCE(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
          AND EXISTS (
              SELECT 1
              FROM auth.mfa_factors f
              WHERE f.user_id = auth.uid()
                AND f.status = 'verified'
          )
    );
$$;
COMMENT ON FUNCTION private.auth_is_admin() IS
'Authoritative Admin gate. Active Admin membership is required, plus an AAL2 session and at least one verified MFA factor. Customer/provider OTP sessions do not qualify.';
-- Keep generic role inspection coherent for dedicated Admin identities.
CREATE OR REPLACE FUNCTION private.auth_user_role()
RETURNS public.user_role
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
    SELECT CASE
        WHEN private.auth_is_admin() THEN 'admin'::public.user_role
        ELSE (
            SELECT p.role
            FROM public.profiles p
            WHERE p.id = auth.uid()
        )
    END;
$$;
COMMENT ON FUNCTION private.auth_user_role() IS
'Returns Admin for an active AAL2 Admin membership; otherwise returns the role from public.profiles for customer/provider identities.';
-- ============================================================================
-- 3. GENERALIZE GENERIC ACTOR FKs TO auth.users
-- ============================================================================
-- These columns describe WHO performed an administrative/moderation/review
-- action. They are not domain ownership columns, so they must be able to point
-- at a dedicated Admin Auth identity that has no public.profiles row.
ALTER TABLE public.audit_logs
    DROP CONSTRAINT audit_logs_actor_id_fkey,
    ADD CONSTRAINT audit_logs_actor_id_fkey
        FOREIGN KEY (actor_id)
        REFERENCES auth.users(id)
        ON DELETE SET NULL;
ALTER TABLE public.craftsman_review_tasks
    DROP CONSTRAINT craftsman_review_tasks_resolved_by_fkey,
    ADD CONSTRAINT craftsman_review_tasks_resolved_by_fkey
        FOREIGN KEY (resolved_by)
        REFERENCES auth.users(id)
        ON DELETE SET NULL;
ALTER TABLE public.craftsman_specialty_change_requests
    DROP CONSTRAINT craftsman_specialty_change_requests_reviewed_by_fkey,
    ADD CONSTRAINT craftsman_specialty_change_requests_reviewed_by_fkey
        FOREIGN KEY (reviewed_by)
        REFERENCES auth.users(id)
        ON DELETE SET NULL;
ALTER TABLE public.platform_settings
    DROP CONSTRAINT platform_settings_updated_by_fkey,
    ADD CONSTRAINT platform_settings_updated_by_fkey
        FOREIGN KEY (updated_by)
        REFERENCES auth.users(id)
        ON DELETE SET NULL;
ALTER TABLE public.reviews
    DROP CONSTRAINT reviews_moderated_by_fkey,
    ADD CONSTRAINT reviews_moderated_by_fkey
        FOREIGN KEY (moderated_by)
        REFERENCES auth.users(id)
        ON DELETE SET NULL;
ALTER TABLE public.service_suggestions
    DROP CONSTRAINT service_suggestions_reviewed_by_fkey,
    ADD CONSTRAINT service_suggestions_reviewed_by_fkey
        FOREIGN KEY (reviewed_by)
        REFERENCES auth.users(id)
        ON DELETE SET NULL;
-- ============================================================================
-- 4. STRUCTURAL SELF-CHECKS
-- ============================================================================
DO $verify$
DECLARE
    v_secdef boolean;
    v_proconfig text[];
    v_policy_count integer;
    v_policy_signature text;
    v_impacted_policy_count integer;
    v_impacted_policy_signature text;
    v_impacted_table_count integer;
    v_impacted_table_signature text;
BEGIN
    IF to_regclass('private.admin_accounts') IS NULL THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: private.admin_accounts is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.block_admin_profile_insert()'::regprocedure
          AND md5(p.prosrc) = '97448863298bd4b61b395dcec3f75ced'
          AND pg_catalog.length(p.prosrc) = 348
          AND p.prosecdef IS TRUE
          AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          AND EXISTS (
              SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg(setting)
              WHERE cfg.setting IN ('search_path=', 'search_path=""')
          )
          AND p.proacl::text = '{postgres=X/postgres}'
          AND NOT has_function_privilege('anon', 'private.block_admin_profile_insert()', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'private.block_admin_profile_insert()', 'EXECUTE')
          AND NOT has_function_privilege('service_role', 'private.block_admin_profile_insert()', 'EXECUTE')
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: dedicated Admin profile-insert guard function source/security/ACL mismatch';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = 'public.profiles'::regclass
          AND t.tgname = 'trg_profiles_block_admin_identity_insert'
          AND t.tgfoid = 'private.block_admin_profile_insert()'::regprocedure
          AND t.tgtype = 7
          AND t.tgenabled = 'O'
          AND t.tgqual IS NULL
          AND t.tgnargs = 0
          AND NOT t.tgisinternal
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: dedicated Admin profile-insert guard trigger is missing, disabled, or has the wrong event/timing';
    END IF;

    SELECT p.prosecdef, p.proconfig
    INTO v_secdef, v_proconfig
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.auth_is_admin()'::regprocedure;

    IF v_secdef IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: private.auth_is_admin() is not SECURITY DEFINER';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM unnest(COALESCE(v_proconfig, ARRAY[]::text[])) cfg
        WHERE cfg IN ('search_path=', 'search_path=""')
    ) THEN
        RAISE EXCEPTION
            'SELF_CHECK_FAILED: private.auth_is_admin() does not pin an empty search_path (proconfig=%)',
            v_proconfig;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.auth_is_admin()'::regprocedure
          AND md5(p.prosrc) = '03425e9a85d940c3ed5978605f19f9cc'
          AND pg_catalog.length(p.prosrc) = 401
          AND p.prosecdef IS TRUE
          AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          AND EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg(setting) WHERE cfg.setting IN ('search_path=', 'search_path=""'))
          AND p.proacl::text = '{postgres=X/postgres,authenticated=X/postgres}'
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: auth_is_admin() exact source/security/ACL pin mismatch';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.auth_user_role()'::regprocedure
          AND md5(p.prosrc) = '93ec0de1683bbb4b2b11bd25efd7a16d'
          AND pg_catalog.length(p.prosrc) = 216
          AND p.prosecdef IS TRUE
          AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          AND EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg(setting) WHERE cfg.setting IN ('search_path=', 'search_path=""'))
          AND p.proacl::text = '{postgres=X/postgres,authenticated=X/postgres}'
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: auth_user_role() exact source/security/ACL pin mismatch';
    END IF;

    IF position('aal' IN pg_catalog.pg_get_functiondef('private.auth_is_admin()'::regprocedure)) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: auth_is_admin() does not enforce AAL2';
    END IF;

    IF position('auth.mfa_factors' IN pg_catalog.pg_get_functiondef('private.auth_is_admin()'::regprocedure)) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: auth_is_admin() does not require a verified MFA factor';
    END IF;

    IF NOT has_function_privilege('authenticated', 'private.auth_is_admin()', 'EXECUTE')
       OR has_function_privilege('anon', 'private.auth_is_admin()', 'EXECUTE')
       OR has_function_privilege('service_role', 'private.auth_is_admin()', 'EXECUTE')
       OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_proc p
           WHERE p.oid = 'private.auth_is_admin()'::regprocedure
             AND p.proacl::text = '{postgres=X/postgres,authenticated=X/postgres}'
       ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: auth_is_admin() ACL differs from pinned Production ACL';
    END IF;

    IF NOT has_function_privilege('authenticated', 'private.auth_user_role()', 'EXECUTE')
       OR has_function_privilege('anon', 'private.auth_user_role()', 'EXECUTE')
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: auth_user_role() ACL is not the existing authenticated-only boundary';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid = 'private.auth_user_role()'::regprocedure
          AND p.prosecdef IS TRUE
          AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          AND EXISTS (
              SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) c
              WHERE c IN ('search_path=', 'search_path=""')
          )
          AND p.proacl::text = '{postgres=X/postgres,authenticated=X/postgres}'
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: auth_user_role() owner/search_path/ACL contract drifted';
    END IF;

    IF position('private.auth_is_admin()' IN pg_catalog.pg_get_functiondef('private.auth_user_role()'::regprocedure)) = 0
       OR position('''admin''::public.user_role' IN pg_catalog.pg_get_functiondef('private.auth_user_role()'::regprocedure)) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: auth_user_role() does not map the authorized dedicated Admin identity to the admin enum value';
    END IF;

    IF position('status = ''verified''' IN pg_catalog.pg_get_functiondef('private.auth_is_admin()'::regprocedure)) = 0
       OR position('a.is_active = true' IN pg_catalog.pg_get_functiondef('private.auth_is_admin()'::regprocedure)) = 0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: auth_is_admin() is missing the verified-MFA or active-membership gate';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role_name)
        CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
                           ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(privilege_name)
        WHERE has_table_privilege(r.role_name, 'private.admin_accounts', p.privilege_name)
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: an API role has direct table privileges on private.admin_accounts';
    END IF;

    SELECT count(*) INTO v_policy_count
      FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND (COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) ILIKE '%auth_is_admin%';

    SELECT md5(string_agg(
               concat_ws('|', schemaname, tablename, policyname,
                         COALESCE(qual, ''), COALESCE(with_check, '')),
               E'\n' ORDER BY schemaname, tablename, policyname))
      INTO v_policy_signature
      FROM pg_catalog.pg_policies
     WHERE schemaname = 'public'
       AND (COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) ILIKE '%auth_is_admin%';

    IF v_policy_count IS DISTINCT FROM 28
       OR v_policy_signature IS DISTINCT FROM 'ad54fb1eba864dc1fcb76ec177e4f87b' THEN
        RAISE EXCEPTION
            'SELF_CHECK_FAILED: expected 28 public Admin-helper policies with signature ad54fb1eba864dc1fcb76ec177e4f87b; found count=% signature=%',
            v_policy_count, v_policy_signature;
    END IF;

    -- Pin every policy (not only Admin-helper policies) on every table whose
    -- policies call auth_is_admin(). This detects an added permissive policy
    -- that could widen access without mentioning auth_is_admin(). The tuple
    -- includes policy command, roles, permissive/restrictive mode, USING,
    -- WITH CHECK, and table RLS/force-RLS flags.
    WITH helper_tables AS (
        SELECT DISTINCT schemaname, tablename
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND (COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) ILIKE '%auth_is_admin%'
    ), all_impacted_policies AS (
        SELECT p.schemaname, p.tablename, p.policyname, p.permissive,
               array_to_string(p.roles, ',') AS roles, p.cmd,
               COALESCE(p.qual, '') AS qual,
               COALESCE(p.with_check, '') AS with_check,
               c.relrowsecurity, c.relforcerowsecurity
        FROM pg_catalog.pg_policies p
        JOIN helper_tables h
          ON h.schemaname = p.schemaname AND h.tablename = p.tablename
        JOIN pg_catalog.pg_class c
          ON c.oid = pg_catalog.to_regclass(format('%I.%I', p.schemaname, p.tablename))
    )
    SELECT count(*), md5(string_agg(
        concat_ws('|', schemaname, tablename, policyname, permissive, roles,
                  cmd, qual, with_check, relrowsecurity::text, relforcerowsecurity::text),
        E'\n' ORDER BY schemaname, tablename, policyname))
    INTO v_impacted_policy_count, v_impacted_policy_signature
    FROM all_impacted_policies;

    IF v_impacted_policy_count IS DISTINCT FROM 42
       OR v_impacted_policy_signature IS DISTINCT FROM 'a0b2420150805e77d2606600c3dcf30a' THEN
        RAISE EXCEPTION
            'SELF_CHECK_FAILED: expected 42 total policies across Admin-helper tables; found count=% signature=%',
            v_impacted_policy_count, v_impacted_policy_signature;
    END IF;

    WITH helper_tables AS (
        SELECT DISTINCT schemaname, tablename
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND (COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) ILIKE '%auth_is_admin%'
    ), affected_tables AS (
        SELECT h.schemaname, h.tablename, c.relrowsecurity, c.relforcerowsecurity
        FROM helper_tables h
        JOIN pg_catalog.pg_class c
          ON c.oid = pg_catalog.to_regclass(format('%I.%I', h.schemaname, h.tablename))
    )
    SELECT count(*), md5(string_agg(
        concat_ws('|', schemaname, tablename, relrowsecurity::text, relforcerowsecurity::text),
        E'\n' ORDER BY schemaname, tablename))
    INTO v_impacted_table_count, v_impacted_table_signature
    FROM affected_tables;

    IF v_impacted_table_count IS DISTINCT FROM 22
       OR v_impacted_table_signature IS DISTINCT FROM '1e58728cfee06d80abb67f9c13cef1ab' THEN
        RAISE EXCEPTION
            'SELF_CHECK_FAILED: expected 22 affected tables with pinned RLS mode; found count=% signature=%',
            v_impacted_table_count, v_impacted_table_signature;
    END IF;

    -- Verify all generalized actor FKs target auth.users.
    -- IMPORTANT: compare relations directly as regclass values. Do not cast
    -- regclass to text for control flow because PostgreSQL may render a
    -- relation name schema-qualified or unqualified depending on search_path.
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.oid = (
            SELECT con.oid
            FROM pg_catalog.pg_constraint con
            WHERE con.conrelid = 'public.audit_logs'::regclass
              AND con.conname = 'audit_logs_actor_id_fkey'
              AND con.contype = 'f'
        )
          AND c.confrelid = 'auth.users'::regclass
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public.audit_logs actor FK does not reference auth.users';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.oid = (
            SELECT con.oid
            FROM pg_catalog.pg_constraint con
            WHERE con.conrelid = 'public.craftsman_review_tasks'::regclass
              AND con.conname = 'craftsman_review_tasks_resolved_by_fkey'
              AND con.contype = 'f'
        )
          AND c.confrelid = 'auth.users'::regclass
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public.craftsman_review_tasks resolved_by FK does not reference auth.users';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.oid = (
            SELECT con.oid
            FROM pg_catalog.pg_constraint con
            WHERE con.conrelid = 'public.craftsman_specialty_change_requests'::regclass
              AND con.conname = 'craftsman_specialty_change_requests_reviewed_by_fkey'
              AND con.contype = 'f'
        )
          AND c.confrelid = 'auth.users'::regclass
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public.craftsman_specialty_change_requests reviewed_by FK does not reference auth.users';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.oid = (
            SELECT con.oid
            FROM pg_catalog.pg_constraint con
            WHERE con.conrelid = 'public.platform_settings'::regclass
              AND con.conname = 'platform_settings_updated_by_fkey'
              AND con.contype = 'f'
        )
          AND c.confrelid = 'auth.users'::regclass
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public.platform_settings updated_by FK does not reference auth.users';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.oid = (
            SELECT con.oid
            FROM pg_catalog.pg_constraint con
            WHERE con.conrelid = 'public.reviews'::regclass
              AND con.conname = 'reviews_moderated_by_fkey'
              AND con.contype = 'f'
        )
          AND c.confrelid = 'auth.users'::regclass
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public.reviews moderated_by FK does not reference auth.users';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        WHERE c.oid = (
            SELECT con.oid
            FROM pg_catalog.pg_constraint con
            WHERE con.conrelid = 'public.service_suggestions'::regclass
              AND con.conname = 'service_suggestions_reviewed_by_fkey'
              AND con.contype = 'f'
        )
          AND c.confrelid = 'auth.users'::regclass
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public.service_suggestions reviewed_by FK does not reference auth.users';
    END IF;

    -- The bridge changes only the referenced identity relation; it preserves
    -- SET NULL on delete, NO ACTION on update, simple match semantics, and
    -- immediate validated constraint enforcement.

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.audit_logs'::regclass
          AND c.conname = 'audit_logs_actor_id_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'auth.users'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.audit_logs'::regclass AND a.attname = 'actor_id' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'auth.users'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: actor FK public.audit_logs.actor_id does not target auth.users with preserved actions';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.craftsman_review_tasks'::regclass
          AND c.conname = 'craftsman_review_tasks_resolved_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'auth.users'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.craftsman_review_tasks'::regclass AND a.attname = 'resolved_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'auth.users'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: actor FK public.craftsman_review_tasks.resolved_by does not target auth.users with preserved actions';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.craftsman_specialty_change_requests'::regclass
          AND c.conname = 'craftsman_specialty_change_requests_reviewed_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'auth.users'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.craftsman_specialty_change_requests'::regclass AND a.attname = 'reviewed_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'auth.users'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: actor FK public.craftsman_specialty_change_requests.reviewed_by does not target auth.users with preserved actions';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.platform_settings'::regclass
          AND c.conname = 'platform_settings_updated_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'auth.users'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.platform_settings'::regclass AND a.attname = 'updated_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'auth.users'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: actor FK public.platform_settings.updated_by does not target auth.users with preserved actions';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.reviews'::regclass
          AND c.conname = 'reviews_moderated_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'auth.users'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.reviews'::regclass AND a.attname = 'moderated_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'auth.users'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: actor FK public.reviews.moderated_by does not target auth.users with preserved actions';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.service_suggestions'::regclass
          AND c.conname = 'service_suggestions_reviewed_by_fkey'
          AND c.contype = 'f'
          AND c.confrelid = 'auth.users'::regclass
          AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.service_suggestions'::regclass AND a.attname = 'reviewed_by' AND NOT a.attisdropped)]::smallint[]
          AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'auth.users'::regclass AND a.attname = 'id' AND NOT a.attisdropped)]::smallint[]
          AND c.confdeltype = 'n'
          AND c.confupdtype = 'a'
          AND c.confmatchtype = 's'
          AND c.convalidated IS TRUE
          AND c.condeferrable IS FALSE
          AND c.condeferred IS FALSE
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: actor FK public.service_suggestions.reviewed_by does not target auth.users with preserved actions';
    END IF;

    RAISE NOTICE 'ADMIN IDENTITY BRIDGE v1.2.3 IDENTITY-SEPARATION STRUCTURAL SELF-CHECK PASSED';
END;
$verify$;
COMMIT;
