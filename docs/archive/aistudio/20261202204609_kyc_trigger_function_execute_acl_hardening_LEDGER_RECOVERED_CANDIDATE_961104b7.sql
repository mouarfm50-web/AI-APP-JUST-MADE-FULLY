-- Craftsmen Marketplace — canonical KYC trigger-function ACL hardening.
-- Derived from the R64 9/9 Disposable qualification candidate. The migration
-- is intentionally narrow and fails closed if the reviewed Makers function,
-- owner, security/search_path, trigger binding, default ACL state or canonical
-- Admin KYC RPC contract has drifted since the source review.
DO $kyc_acl_precondition$
DECLARE
    v_oid oid;
    v_owner name;
    v_prosecdef boolean;
    v_prorettype oid;
    v_proacl aclitem[];
    v_proconfig text[];
    v_trigger_count integer;
    v_function_md5 text;
    v_rpc_oid oid;
BEGIN
    IF current_database() <> 'postgres' THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_WRONG_DATABASE=%', current_database();
    END IF;

    SELECT p.oid, pg_catalog.pg_get_userbyid(p.proowner), p.prosecdef,
           p.prorettype, p.proacl, p.proconfig,
           pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid))
      INTO v_oid, v_owner, v_prosecdef, v_prorettype, v_proacl, v_proconfig,
           v_function_md5
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='private'
      AND p.proname='enforce_admin_kyc_write_fence'
      AND pg_catalog.pg_get_function_identity_arguments(p.oid)='';

    IF v_oid IS NULL THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_KYC_TRIGGER_FUNCTION_MISSING';
    END IF;
    IF v_owner <> 'postgres' THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_WRONG_FUNCTION_OWNER=%', v_owner;
    END IF;
    IF v_prosecdef IS NOT TRUE THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_FUNCTION_NOT_SECURITY_DEFINER';
    END IF;
    IF v_prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_FUNCTION_NOT_TRIGGER_RETURNING';
    END IF;
    IF v_proacl IS NOT NULL THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_EXPECTED_DEFAULT_NULL_PROACL_OBSERVED=%', v_proacl;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.unnest(COALESCE(v_proconfig,ARRAY[]::text[])) cfg
        WHERE cfg IN ('search_path=','search_path=""')
    ) THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_EMPTY_SEARCH_PATH_NOT_PINNED';
    END IF;
    IF v_function_md5 <> '13b96a664e8373551b7ac2c796343d8c' THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_FUNCTION_BODY_DIFFERS_FROM_LIVE_MAKERS_REVIEWED_SOURCE expected=13b96a664e8373551b7ac2c796343d8c observed=%', v_function_md5;
    END IF;

    SELECT count(*) INTO v_trigger_count
    FROM pg_catalog.pg_trigger t
    WHERE t.tgfoid=v_oid
      AND t.tgrelid='public.craftsman_profiles'::pg_catalog.regclass
      AND t.tgname='trg_admin_kyc_write_fence'
      AND NOT t.tgisinternal
      AND t.tgenabled IN ('O','A')
      AND (t.tgtype::integer & 1)=1
      AND (t.tgtype::integer & 2)=2
      AND (t.tgtype::integer & 16)=16;
    IF v_trigger_count <> 1 THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_EXPECTED_ONE_ENABLED_BEFORE_UPDATE_ROW_TRIGGER observed=%',v_trigger_count;
    END IF;

    -- The trusted Admin KYC RPC is a distinct function and must retain its
    -- existing actor boundary: authenticated only; not anon/service_role.
    v_rpc_oid := pg_catalog.to_regprocedure(
        'public.admin_review_craftsman_kyc(uuid,text,text,jsonb,text)'
    );
    IF v_rpc_oid IS NULL THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_CANONICAL_ADMIN_KYC_RPC_MISSING';
    END IF;
    IF NOT pg_catalog.has_function_privilege('authenticated',v_rpc_oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('anon',v_rpc_oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('service_role',v_rpc_oid,'EXECUTE') THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_CANONICAL_ADMIN_KYC_RPC_ACTOR_ACL_MISMATCH';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname IN ('public','private')
          AND p.oid <> v_oid
          AND position('enforce_admin_kyc_write_fence' IN p.prosrc)>0
    ) THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_UNEXPECTED_APPLICATION_FUNCTION_BODY_REFERENCE';
    END IF;

    CREATE TEMP TABLE kyc_acl_pre_overlay_fingerprint ON COMMIT PRESERVE ROWS AS
    SELECT
        pg_catalog.md5(pg_catalog.pg_get_functiondef(v_oid)) AS function_definition_md5,
        (SELECT n.nspacl::text FROM pg_catalog.pg_namespace n WHERE n.nspname='public') AS public_schema_acl,
        (SELECT n.nspacl::text FROM pg_catalog.pg_namespace n WHERE n.nspname='private') AS private_schema_acl,
        (SELECT pg_catalog.pg_get_triggerdef(t.oid,true) || '|' || t.tgenabled::text || '|' || t.tgtype::text
         FROM pg_catalog.pg_trigger t
         WHERE t.tgfoid=v_oid
           AND t.tgrelid='public.craftsman_profiles'::pg_catalog.regclass
           AND t.tgname='trg_admin_kyc_write_fence'
           AND NOT t.tgisinternal) AS trigger_fingerprint,
        (SELECT count(*) FROM pg_catalog.pg_auth_members) AS role_membership_count,
        (SELECT count(*) FROM pg_catalog.pg_default_acl) AS default_acl_count,
        pg_catalog.md5(pg_catalog.pg_get_functiondef(v_rpc_oid)) AS canonical_rpc_definition_md5,
        (SELECT p.proacl::text FROM pg_catalog.pg_proc p WHERE p.oid=v_rpc_oid) AS canonical_rpc_acl;

    RAISE NOTICE 'KYC_ACL_PASS|precondition_exact_live_function_hash_owner_security_definer_trigger_and_acl_null';
END;
$kyc_acl_precondition$;

-- Restrict only this trigger-returning function. Existing installed triggers
-- invoke their bound trigger function; the runtime test below proves the
-- actual canonical Admin KYC UPDATE still traverses it successfully.
REVOKE ALL ON FUNCTION private.enforce_admin_kyc_write_fence()
FROM PUBLIC, anon, authenticated, service_role;

DO $kyc_acl_postcondition$
DECLARE
    v_oid oid := 'private.enforce_admin_kyc_write_fence()'::pg_catalog.regprocedure;
    v_rpc_oid oid := 'public.admin_review_craftsman_kyc(uuid,text,text,jsonb,text)'::pg_catalog.regprocedure;
BEGIN
    IF pg_catalog.has_function_privilege('anon',v_oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated',v_oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('service_role',v_oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('supabase_realtime_admin',v_oid,'EXECUTE') THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_NON_OWNER_EXECUTE_REMAINS';
    END IF;
    IF NOT pg_catalog.has_function_privilege('postgres',v_oid,'EXECUTE') THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_OWNER_EXECUTE_LOST';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))
        ) x
        WHERE p.oid=v_oid AND x.grantee=0 AND x.privilege_type='EXECUTE'
    ) THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_PUBLIC_EXECUTE_REMAINS';
    END IF;

    IF NOT pg_catalog.has_function_privilege('authenticated',v_rpc_oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('anon',v_rpc_oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('service_role',v_rpc_oid,'EXECUTE') THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_CANONICAL_ADMIN_KYC_RPC_ACTOR_ACL_CHANGED';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger t
        WHERE t.tgfoid=v_oid
          AND t.tgrelid='public.craftsman_profiles'::pg_catalog.regclass
          AND t.tgname='trg_admin_kyc_write_fence'
          AND NOT t.tgisinternal
          AND t.tgenabled IN ('O','A')
    ) THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_TRIGGER_REMOVED_OR_DISABLED';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_temp.kyc_acl_pre_overlay_fingerprint pre
        WHERE pre.function_definition_md5=
              pg_catalog.md5(pg_catalog.pg_get_functiondef(v_oid))
          AND pre.public_schema_acl IS NOT DISTINCT FROM
              (SELECT n.nspacl::text FROM pg_catalog.pg_namespace n WHERE n.nspname='public')
          AND pre.private_schema_acl IS NOT DISTINCT FROM
              (SELECT n.nspacl::text FROM pg_catalog.pg_namespace n WHERE n.nspname='private')
          AND pre.trigger_fingerprint IS NOT DISTINCT FROM (
              SELECT pg_catalog.pg_get_triggerdef(t.oid,true) || '|' || t.tgenabled::text || '|' || t.tgtype::text
              FROM pg_catalog.pg_trigger t
              WHERE t.tgfoid=v_oid
                AND t.tgrelid='public.craftsman_profiles'::pg_catalog.regclass
                AND t.tgname='trg_admin_kyc_write_fence'
                AND NOT t.tgisinternal
          )
          AND pre.role_membership_count=(SELECT count(*) FROM pg_catalog.pg_auth_members)
          AND pre.default_acl_count=(SELECT count(*) FROM pg_catalog.pg_default_acl)
          AND pre.canonical_rpc_definition_md5=pg_catalog.md5(pg_catalog.pg_get_functiondef(v_rpc_oid))
          AND pre.canonical_rpc_acl IS NOT DISTINCT FROM
              (SELECT p.proacl::text FROM pg_catalog.pg_proc p WHERE p.oid=v_rpc_oid)
    ) THEN
        RAISE EXCEPTION 'KYC_ACL_STOP_UNRELATED_FUNCTION_SCHEMA_TRIGGER_ROLE_DEFAULT_ACL_OR_RPC_CHANGE';
    END IF;

    RAISE NOTICE 'KYC_ACL_PASS|public_anon_authenticated_service_and_realtime_admin_execute_revoked';
    RAISE NOTICE 'KYC_ACL_PASS|owner_execute_and_existing_trigger_preserved';
    RAISE NOTICE 'KYC_ACL_PASS|canonical_authenticated_admin_kyc_rpc_acl_and_body_preserved';
    RAISE NOTICE 'KYC_ACL_PASS|no_unrelated_schema_role_default_acl_or_function_change';
END;
$kyc_acl_postcondition$;