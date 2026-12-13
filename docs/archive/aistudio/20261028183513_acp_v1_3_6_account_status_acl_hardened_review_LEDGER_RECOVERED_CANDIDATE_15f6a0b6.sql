-- ============================================================================
-- Craftsmen Marketplace — Account Control Plane / Suspension Foundation
-- Version: 1.3.6 — VIEW ACL GUARDS / MANAGED POSTGRES ROLE PREFLIGHT — FIX3.2 MANAGED-POSTGRES R1
-- Date: 2026-11-13
-- Status: MANAGED-POSTGRES EXECUTION-ROLE REVISION — BUSINESS-BEHAVIOR BODY PRESERVED; EXACT-BYTE LAB REQUALIFICATION REQUIRED BEFORE PRODUCTION
--
-- PURPOSE
--   Establish server-authoritative ACCOUNT ACTIVE/SUSPENDED state for customer
--   and provider accounts, canonical Admin suspend/reactivate operations, and
--   the minimum authoritative enforcement points required by Spec v1.4.
--
-- DEPENDENCY
--   Requires the applied Admin Identity Bridge v1.2.3 to exist first:
--     private.admin_accounts
--     private.auth_is_admin() [AAL2 + verified MFA + active membership]
--
-- IMPORTANT
--   This managed-Postgres compatibility revision retains the canonical CLI
--   migration path `20261028183513_acp_v1_3_6_account_status_acl_hardened_review.sql`.
--   The filename does NOT imply approval. Its only SQL behavior change from
--   exact FIX3.2 is the executor preflight: hosted Supabase deliberately does
--   not grant SUPERUSER to its `postgres` role. This exact revision must pass
--   fresh disposable pre-ACP Lab requalification before Production promotion.
--   Do not reuse protected, previously migrated Lab targets.
--
-- DESIGN BOUNDARY
--   * Account status is independent from KYC status.
--   * Customer/provider suspension does not modify wallet money.
--   * Suspended users retain login/status/history/wallet/delete access.
--   * New Request / new Match / new Chat send are blocked server-side.
--   * Idempotent replay of an already-committed Request/Match remains allowed;
--     suspension blocks only fresh operations, not recovery of prior success.
--   * Existing in-flight operations are not cancelled by this migration.
--   * Top-up initiation has no evidenced entry function in the current database.
--     This backend candidate is NOT full §L.3 closure until the future Paymob
--     initiation path applies the same ACTIVE-account gate server-side.
--   * KYC SUSPEND remains a separate KYC state and is not reused as account
--     suspension state. The mobile status screen and Admin UI remain outside
--     this SQL artifact; no current Flutter source is present in the Library.
--
-- ============================================================================

BEGIN;
-- Execute through the canonical Supabase CLI connection as database role
-- `postgres`. Hosted Supabase intentionally withholds true SUPERUSER from this
-- role; `rolsuper=false` is expected and is NOT a migration blocker. The DDL
-- below changes objects already owned by postgres and creates new objects as
-- postgres. Check the exact ownership and schema-creation prerequisites instead
-- of requiring an unavailable superuser attribute.
DO $execution_role_preflight$
DECLARE
    v_unowned_relation text;
    v_unowned_function text;
BEGIN
    IF current_user IS DISTINCT FROM 'postgres' THEN
        RAISE EXCEPTION
            'EXECUTION_ROLE_ERROR: run this migration as the Supabase-managed postgres role; current_user=%',
            current_user;
    END IF;

    IF NOT (
        pg_catalog.has_schema_privilege(current_user, 'public', 'USAGE')
        AND pg_catalog.has_schema_privilege(current_user, 'public', 'CREATE')
        AND pg_catalog.has_schema_privilege(current_user, 'private', 'USAGE')
        AND pg_catalog.has_schema_privilege(current_user, 'private', 'CREATE')
    ) THEN
        RAISE EXCEPTION
            'EXECUTION_ROLE_ERROR: postgres must have USAGE and CREATE on public and private schemas';
    END IF;

    -- These relations are altered, receive triggers, or have ownership pinned
    -- later. Fail before any DDL if Production ownership has drifted.
    SELECT pg_catalog.format('%I.%I', n.nspname, c.relname)
    INTO v_unowned_relation
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid IN (
        pg_catalog.to_regclass('public.profiles'),
        pg_catalog.to_regclass('public.jobs'),
        pg_catalog.to_regclass('public.notifications'),
        pg_catalog.to_regclass('public.public_craftsman_profiles')
    )
      AND c.relowner IS DISTINCT FROM 'postgres'::regrole
    ORDER BY n.nspname, c.relname
    LIMIT 1;

    IF v_unowned_relation IS NOT NULL THEN
        RAISE EXCEPTION
            'EXECUTION_ROLE_ERROR: required relation is not postgres-owned: %',
            v_unowned_relation;
    END IF;

    -- CREATE OR REPLACE requires ownership of the existing routine. New
    -- routines are created as current_user, which is asserted above.
    SELECT pg_catalog.format(
        '%I.%I(%s)', n.nspname, p.proname,
        pg_catalog.pg_get_function_identity_arguments(p.oid)
    )
    INTO v_unowned_function
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE p.oid IN (
        pg_catalog.to_regprocedure('private.critical_push_notification_types()'),
        pg_catalog.to_regprocedure('public.publish_job_with_reservation(uuid,text)'),
        pg_catalog.to_regprocedure('private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'),
        pg_catalog.to_regprocedure('private.accept_job_match_core(uuid,text)'),
        pg_catalog.to_regprocedure('public.send_match_chat_message(uuid,text)')
    )
      AND p.proowner IS DISTINCT FROM 'postgres'::regrole
    ORDER BY n.nspname, p.proname
    LIMIT 1;

    IF v_unowned_function IS NOT NULL THEN
        RAISE EXCEPTION
            'EXECUTION_ROLE_ERROR: required existing function is not postgres-owned: %',
            v_unowned_function;
    END IF;
END;
$execution_role_preflight$;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '45s';
-- ============================================================================
-- 0. SOURCE / DEPENDENCY PREFLIGHT
-- ============================================================================
DO $preflight$
DECLARE
    v_hash text;
    v_len integer;
    v_existing_notification_types text[];
    v_cfg text[];
    v_secdef boolean;
BEGIN
    IF pg_catalog.to_regclass('private.admin_accounts') IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.admin_accounts is missing; apply Admin Identity Bridge first';
    END IF;

    IF pg_catalog.to_regprocedure('private.auth_is_admin()') IS NULL THEN
        RAISE EXCEPTION
            'DEPENDENCY_ERROR: private.auth_is_admin() is missing';
    END IF;

    -- The Admin Identity Bridge is a separate, applied prerequisite. Pin the
    -- exact MFA/AAL2 membership gate consumed by this Account Control Plane.
    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc), p.prosecdef, p.proconfig
    INTO v_hash, v_len, v_secdef, v_cfg
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.auth_is_admin()'::regprocedure;
    IF v_hash IS DISTINCT FROM '03425e9a85d940c3ed5978605f19f9cc'
       OR v_len IS DISTINCT FROM 401
       OR v_secdef IS DISTINCT FROM TRUE
       OR NOT ('search_path=""' = ANY(COALESCE(v_cfg, ARRAY[]::text[]))) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: private.auth_is_admin() no longer matches the verified AAL2/MFA Admin Bridge contract';
    END IF;

    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc)
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.publish_job_with_reservation(uuid,text)'::regprocedure;
    IF v_hash IS DISTINCT FROM '6be4e07febbab928e93498d0eab83599'
       OR v_len IS DISTINCT FROM 30744 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: publish_job_with_reservation() hash=% len=%', v_hash, v_len;
    END IF;

    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc)
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'::regprocedure;
    IF v_hash IS DISTINCT FROM '7d17f8b7dbe553de94dbe0bd3b22d39e'
       OR v_len IS DISTINCT FROM 7300 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: get_broadcast_eligible_craftsmen() hash=% len=%', v_hash, v_len;
    END IF;

    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc)
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.accept_job_match_core(uuid,text)'::regprocedure;
    IF v_hash IS DISTINCT FROM '362bd55e3ac89909868571efea26868f'
       OR v_len IS DISTINCT FROM 29044 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: accept_job_match_core() hash=% len=%', v_hash, v_len;
    END IF;

    -- Pin both unmodified consumers of the canonical eligibility function.
    -- The publish financial outcome and per-craftsman discovery path must not
    -- silently drift away from the account-status-filtered implementation.
    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc), p.prosecdef, p.proconfig
    INTO v_hash, v_len, v_secdef, v_cfg
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.published_job_has_eligible_craftsperson(uuid)'::regprocedure;
    IF v_hash IS DISTINCT FROM '9af6c557fdba507fd1ff115fa1c3aeb8'
       OR v_len IS DISTINCT FROM 295
       OR v_secdef IS DISTINCT FROM TRUE
       OR NOT ('search_path=""' = ANY(COALESCE(v_cfg, ARRAY[]::text[]))) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: private.published_job_has_eligible_craftsperson(uuid) changed';
    END IF;

    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc), p.prosecdef, p.proconfig
    INTO v_hash, v_len, v_secdef, v_cfg
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.auth_can_discover_job(uuid)'::regprocedure;
    IF v_hash IS DISTINCT FROM 'a1a5a0f50c00bc0a157299c7d72dbcb8'
       OR v_len IS DISTINCT FROM 375
       OR v_secdef IS DISTINCT FROM TRUE
       OR NOT ('search_path=""' = ANY(COALESCE(v_cfg, ARRAY[]::text[]))) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: private.auth_can_discover_job(uuid) changed';
    END IF;

    -- Normalize CRLF/LF before hashing: PostgreSQL source text can preserve
    -- platform line endings even when the SQL logic is byte-for-byte equivalent.
    SELECT md5(pg_catalog.replace(
            pg_catalog.replace(p.prosrc, pg_catalog.chr(13) || pg_catalog.chr(10), pg_catalog.chr(10)),
            pg_catalog.chr(13), pg_catalog.chr(10)
        )), pg_catalog.length(pg_catalog.replace(
            pg_catalog.replace(p.prosrc, pg_catalog.chr(13) || pg_catalog.chr(10), pg_catalog.chr(10)),
            pg_catalog.chr(13), pg_catalog.chr(10)
        ))
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.send_match_chat_message(uuid,text)'::regprocedure;
    IF v_hash IS DISTINCT FROM '776bf6f7c0c4ac3857cedd1aad962b4b'
       OR v_len IS DISTINCT FROM 3897 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: send_match_chat_message() hash=% len=%', v_hash, v_len;
    END IF;

    SELECT md5(pg_catalog.replace(
            pg_catalog.replace(p.prosrc, pg_catalog.chr(13) || pg_catalog.chr(10), pg_catalog.chr(10)),
            pg_catalog.chr(13), pg_catalog.chr(10)
        )), pg_catalog.length(pg_catalog.replace(
            pg_catalog.replace(p.prosrc, pg_catalog.chr(13) || pg_catalog.chr(10), pg_catalog.chr(10)),
            pg_catalog.chr(13), pg_catalog.chr(10)
        )), p.prosecdef, p.proconfig
    INTO v_hash, v_len, v_secdef, v_cfg
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.accept_job_match(uuid,text)'::regprocedure;
    IF v_hash IS DISTINCT FROM '21a02de76e0e88ba6d8bf62edb401775'
       OR v_len IS DISTINCT FROM 1671
       OR v_secdef IS DISTINCT FROM TRUE
       OR NOT ('search_path=""' = ANY(COALESCE(v_cfg, ARRAY[]::text[]))) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: public.accept_job_match(uuid,text) wrapper changed';
    END IF;

    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc)
    INTO v_hash, v_len
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.critical_push_notification_types()'::regprocedure;
    IF v_hash IS DISTINCT FROM 'a4a3ef82b1f5f712f7af3aaa7330f846'
       OR v_len IS DISTINCT FROM 235 THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: critical_push_notification_types() hash=% len=%', v_hash, v_len;
    END IF;

    -- The new Admin RPC relies on this existing server-side notification
    -- writer. Pin the exact array overload called below; do not assume that an
    -- overload with different semantics is interchangeable.
    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc), p.prosecdef, p.proconfig
    INTO v_hash, v_len, v_secdef, v_cfg
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)'::regprocedure;
    IF v_hash IS DISTINCT FROM '7d5e68520a521790a8777c223e95ce09'
       OR v_len IS DISTINCT FROM 1667
       OR v_secdef IS DISTINCT FROM TRUE
       OR NOT ('search_path=""' = ANY(COALESCE(v_cfg, ARRAY[]::text[]))) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: private.enqueue_notification(uuid[],text,text,text,text,text,jsonb) changed';
    END IF;

    -- The notification insert trigger is the durable outbox-seeding boundary
    -- for critical push types. Preserve its exact existing implementation and
    -- trigger attachment while extending the single critical-type allowlist.
    SELECT md5(pg_catalog.replace(
            pg_catalog.replace(p.prosrc, pg_catalog.chr(13) || pg_catalog.chr(10), pg_catalog.chr(10)),
            pg_catalog.chr(13), pg_catalog.chr(10)
        )), pg_catalog.length(pg_catalog.replace(
            pg_catalog.replace(p.prosrc, pg_catalog.chr(13) || pg_catalog.chr(10), pg_catalog.chr(10)),
            pg_catalog.chr(13), pg_catalog.chr(10)
        )), p.prosecdef, p.proconfig
    INTO v_hash, v_len, v_secdef, v_cfg
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.seed_notification_push_deliveries()'::regprocedure;
    IF v_hash IS DISTINCT FROM '660990da0223da9c85a5a6677ff0b56c'
       OR v_len IS DISTINCT FROM 3705
       OR v_secdef IS DISTINCT FROM TRUE
       OR NOT ('search_path=""' = ANY(COALESCE(v_cfg, ARRAY[]::text[]))) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: private.seed_notification_push_deliveries() changed';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = 'public.notifications'::regclass
          AND t.tgname = 'seed_notification_push_deliveries_after_insert'
          AND t.tgfoid = 'private.seed_notification_push_deliveries()'::regprocedure
          AND NOT t.tgisinternal
    ) THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: notification push outbox seed trigger is missing or rebound';
    END IF;

    -- Customer publication reaches craftsmen through both the public live feed
    -- and the asynchronous JOB_AVAILABLE notification path. Pin every unchanged
    -- bridge in that chain so filtering ACTIVE accounts cannot be bypassed by a
    -- drifted wrapper/trigger that no longer delegates to the canonical eligibility function.
    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc), p.prosecdef, p.proconfig
    INTO v_hash, v_len, v_secdef, v_cfg
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.job_broadcast_recipients(uuid,integer)'::regprocedure;
    IF v_hash IS DISTINCT FROM '1fcf9f114085e22a125242ca52056865'
       OR v_len IS DISTINCT FROM 803
       OR v_secdef IS DISTINCT FROM TRUE
       OR NOT ('search_path=""' = ANY(COALESCE(v_cfg, ARRAY[]::text[]))) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: private.job_broadcast_recipients(uuid,integer) changed';
    END IF;

    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc), p.prosecdef, p.proconfig
    INTO v_hash, v_len, v_secdef, v_cfg
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.get_broadcast_job_cards()'::regprocedure;
    IF v_hash IS DISTINCT FROM '91580c1ccf4eff21584fda246f5b0ae3'
       OR v_len IS DISTINCT FROM 702
       OR v_secdef IS DISTINCT FROM TRUE
       OR NOT ('search_path=""' = ANY(COALESCE(v_cfg, ARRAY[]::text[]))) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: private.get_broadcast_job_cards() changed';
    END IF;

    SELECT md5(p.prosrc), pg_catalog.length(p.prosrc), p.prosecdef, p.proconfig
    INTO v_hash, v_len, v_secdef, v_cfg
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'private.notify_job_broadcast()'::regprocedure;
    IF v_hash IS DISTINCT FROM 'ba2a969990c495a338c92cdc77854181'
       OR v_len IS DISTINCT FROM 5967
       OR v_secdef IS DISTINCT FROM TRUE
       OR NOT ('search_path=""' = ANY(COALESCE(v_cfg, ARRAY[]::text[]))) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: private.notify_job_broadcast() changed';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = 'public.audit_logs'::regclass
          AND t.tgname = 'notify_job_broadcast_after_publish_audit'
          AND t.tgfoid = 'private.notify_job_broadcast()'::regprocedure
          AND NOT t.tgisinternal
          AND pg_catalog.strpos(pg_catalog.pg_get_triggerdef(t.oid, true), 'AFTER INSERT') > 0
          AND pg_catalog.strpos(pg_catalog.pg_get_triggerdef(t.oid, true), 'PUBLISH_JOB_RESERVED') > 0
    ) THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: publish-to-broadcast audit trigger is missing, rebound, or no longer handles publish events';
    END IF;

    -- Source hashes do not prove the execution identity or ACL. Pin the owner,
    -- SECURITY DEFINER mode and empty search_path for every preserved function
    -- whose privileges cross a security or financial boundary.
    IF EXISTS (
        SELECT 1
        FROM (VALUES
            ('private.auth_is_admin()', TRUE),
            ('public.publish_job_with_reservation(uuid,text)', TRUE),
            ('private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)', TRUE),
            ('private.accept_job_match_core(uuid,text)', TRUE),
            ('public.send_match_chat_message(uuid,text)', TRUE),
            ('private.critical_push_notification_types()', FALSE),
            ('private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)', TRUE),
            ('private.seed_notification_push_deliveries()', TRUE),
            ('private.job_broadcast_recipients(uuid,integer)', TRUE),
            ('private.get_broadcast_job_cards()', TRUE),
            ('private.notify_job_broadcast()', TRUE),
            ('private.published_job_has_eligible_craftsperson(uuid)', TRUE),
            ('private.auth_can_discover_job(uuid)', TRUE),
            ('public.accept_job_match(uuid,text)', TRUE)
        ) AS expected(signature, is_security_definer)
        JOIN pg_catalog.pg_proc p
          ON p.oid = pg_catalog.to_regprocedure(expected.signature)
        WHERE p.proowner IS DISTINCT FROM 'postgres'::regrole
           OR p.prosecdef IS DISTINCT FROM expected.is_security_definer
           OR NOT ('search_path=""' = ANY(COALESCE(p.proconfig, ARRAY[]::text[])))
    ) THEN
        RAISE EXCEPTION 'SECURITY_CONTRACT_DRIFT: a pinned function owner, SECURITY DEFINER mode, or empty search_path changed';
    END IF;

    -- Preserve effective EXECUTE boundaries of existing entry points and
    -- keep private financial/security primitives inaccessible to API roles.
    IF NOT has_function_privilege('authenticated','private.auth_is_admin()','EXECUTE')
       OR has_function_privilege('service_role','private.auth_is_admin()','EXECUTE')
       OR has_function_privilege('anon','private.auth_is_admin()','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.auth_is_admin()'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR has_function_privilege('authenticated','private.critical_push_notification_types()','EXECUTE')
       OR has_function_privilege('service_role','private.critical_push_notification_types()','EXECUTE')
       OR has_function_privilege('anon','private.critical_push_notification_types()','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.critical_push_notification_types()'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR NOT has_function_privilege('authenticated','public.publish_job_with_reservation(uuid,text)','EXECUTE')
       OR NOT has_function_privilege('service_role','public.publish_job_with_reservation(uuid,text)','EXECUTE')
       OR has_function_privilege('anon','public.publish_job_with_reservation(uuid,text)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'public.publish_job_with_reservation(uuid,text)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR NOT has_function_privilege('authenticated','public.accept_job_match(uuid,text)','EXECUTE')
       OR NOT has_function_privilege('service_role','public.accept_job_match(uuid,text)','EXECUTE')
       OR has_function_privilege('anon','public.accept_job_match(uuid,text)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'public.accept_job_match(uuid,text)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR NOT has_function_privilege('authenticated','public.send_match_chat_message(uuid,text)','EXECUTE')
       OR has_function_privilege('service_role','public.send_match_chat_message(uuid,text)','EXECUTE')
       OR has_function_privilege('anon','public.send_match_chat_message(uuid,text)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'public.send_match_chat_message(uuid,text)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR NOT has_function_privilege('authenticated','private.auth_can_discover_job(uuid)','EXECUTE')
       OR has_function_privilege('service_role','private.auth_can_discover_job(uuid)','EXECUTE')
       OR has_function_privilege('anon','private.auth_can_discover_job(uuid)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.auth_can_discover_job(uuid)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR NOT has_function_privilege('authenticated','private.get_broadcast_job_cards()','EXECUTE')
       OR NOT has_function_privilege('service_role','private.get_broadcast_job_cards()','EXECUTE')
       OR has_function_privilege('anon','private.get_broadcast_job_cards()','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.get_broadcast_job_cards()'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR has_function_privilege('authenticated','private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)','EXECUTE')
       OR has_function_privilege('service_role','private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)','EXECUTE')
       OR has_function_privilege('anon','private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR has_function_privilege('authenticated','private.accept_job_match_core(uuid,text)','EXECUTE')
       OR has_function_privilege('service_role','private.accept_job_match_core(uuid,text)','EXECUTE')
       OR has_function_privilege('anon','private.accept_job_match_core(uuid,text)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.accept_job_match_core(uuid,text)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR has_function_privilege('authenticated','private.published_job_has_eligible_craftsperson(uuid)','EXECUTE')
       OR has_function_privilege('service_role','private.published_job_has_eligible_craftsperson(uuid)','EXECUTE')
       OR has_function_privilege('anon','private.published_job_has_eligible_craftsperson(uuid)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.published_job_has_eligible_craftsperson(uuid)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR has_function_privilege('authenticated','private.job_broadcast_recipients(uuid,integer)','EXECUTE')
       OR has_function_privilege('service_role','private.job_broadcast_recipients(uuid,integer)','EXECUTE')
       OR has_function_privilege('anon','private.job_broadcast_recipients(uuid,integer)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.job_broadcast_recipients(uuid,integer)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR has_function_privilege('authenticated','private.notify_job_broadcast()','EXECUTE')
       OR has_function_privilege('service_role','private.notify_job_broadcast()','EXECUTE')
       OR has_function_privilege('anon','private.notify_job_broadcast()','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.notify_job_broadcast()'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR has_function_privilege('authenticated','private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)','EXECUTE')
       OR has_function_privilege('service_role','private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)','EXECUTE')
       OR has_function_privilege('anon','private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.enqueue_notification(uuid[],text,text,text,text,text,jsonb)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
       OR has_function_privilege('authenticated','private.seed_notification_push_deliveries()','EXECUTE')
       OR has_function_privilege('service_role','private.seed_notification_push_deliveries()','EXECUTE')
       OR has_function_privilege('anon','private.seed_notification_push_deliveries()','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.seed_notification_push_deliveries()'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
    THEN
        RAISE EXCEPTION 'EXECUTE_ACL_DRIFT: existing publish, accept, chat, eligibility, broadcast, or notification function grants changed';
    END IF;

    IF pg_catalog.to_regtype('public.account_status') IS NOT NULL THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: public.account_status already exists';
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='profiles'
          AND column_name IN ('account_status','suspension_reason','suspended_at')
    ) THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: one or more account-status columns already exist on profiles';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint
        WHERE conrelid='public.profiles'::regclass
          AND conname='profiles_suspension_state_consistency'
    ) THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: profiles_suspension_state_consistency already exists';
    END IF;

    IF pg_catalog.to_regclass('private.admin_account_status_write_contexts') IS NOT NULL THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: admin_account_status_write_contexts already exists';
    END IF;

    IF pg_catalog.to_regprocedure('public.admin_set_account_status(uuid,text,text,text)') IS NOT NULL THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: admin_set_account_status already exists; do not replace an unreviewed implementation';
    END IF;

    IF pg_catalog.to_regprocedure('private.enforce_account_status_write_fence()') IS NOT NULL THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: account status UPDATE fence function already exists';
    END IF;
    IF pg_catalog.to_regprocedure('private.enforce_account_status_insert_fence()') IS NOT NULL THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: account status INSERT fence function already exists';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.profiles'::regclass
          AND tgname IN ('trg_profiles_account_status_write_fence','trg_profiles_account_status_insert_fence')
          AND NOT tgisinternal
    ) THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: one or more account status profile fence triggers already exist';
    END IF;

    IF pg_catalog.to_regprocedure('private.enforce_active_customer_job_insert()') IS NOT NULL THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: customer job INSERT fence function already exists';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.jobs'::regclass
          AND tgname='trg_jobs_active_customer_insert_fence'
          AND NOT tgisinternal
    ) THEN
        RAISE EXCEPTION 'MIGRATION_STATE_ERROR: customer job INSERT fence trigger already exists';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint
        WHERE conrelid='public.notifications'::regclass
          AND conname='notifications_type_known'
          AND convalidated
    ) THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: validated notifications_type_known constraint is missing';
    END IF;

    -- Source-pinned reconstruction guard for the existing notification-type
    -- contract. The migration intentionally replaces this CHECK, so fail closed
    -- if the expected pre-migration set of known types has drifted. Parse the
    -- quoted text constants instead of relying on formatter-specific whitespace.
    SELECT COALESCE(
            pg_catalog.array_agg(m[1] ORDER BY m[1]),
            ARRAY[]::text[]
        )
    INTO v_existing_notification_types
    FROM pg_catalog.pg_constraint c
    CROSS JOIN LATERAL pg_catalog.regexp_matches(
            pg_catalog.pg_get_constraintdef(c.oid, true),
            '''([^'']+)''::text',
            'g'
        ) AS m
    WHERE c.conrelid='public.notifications'::regclass
      AND c.conname='notifications_type_known';

    IF v_existing_notification_types IS DISTINCT FROM ARRAY[
        'CORRECTION_REQUIRED',
        'JOB_AVAILABLE',
        'JOB_EXPIRED',
        'KYC_APPROVED',
        'KYC_REJECTED',
        'KYC_RESUBMITTED',
        'KYC_SUBMITTED',
        'KYC_SUSPENDED',
        'MATCH_CREATED'
    ]::text[]
    THEN
        RAISE EXCEPTION
            'SOURCE_DRIFT: notifications_type_known known-type set=%',
            v_existing_notification_types;
    END IF;

    IF pg_catalog.to_regclass('public.public_craftsman_profiles') IS NULL THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: public_craftsman_profiles view is missing';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.btrim(
            pg_catalog.regexp_replace(
                pg_catalog.regexp_replace(
                    pg_catalog.pg_get_viewdef('public.public_craftsman_profiles'::regclass, true),
                    '[[:space:]]+', ' ', 'g'
                ),
                '\m(public|private)\.', '', 'g'
            )
        )
    ) INTO v_hash;
    v_hash := pg_catalog.regexp_replace(v_hash, '[()]', '', 'g');

    IF pg_catalog.right(v_hash, 1) = ';' THEN
        v_hash := pg_catalog.left(v_hash, pg_catalog.length(v_hash) - 1);
    END IF;

    IF v_hash IS DISTINCT FROM
       $view_expected$select cp.id, cp.primary_craft_id, cp.is_available, p.first_name, p.last_name from craftsman_profiles cp join profiles p on p.id = cp.id where cp.kyc_status = 'approved'::kyc_status$view_expected$
    THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: public_craftsman_profiles definition=%', v_hash;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class c
        WHERE c.oid = 'public.public_craftsman_profiles'::regclass
          AND c.relowner = 'postgres'::regrole
          AND c.relkind = 'v'
          AND c.reloptions @> ARRAY['security_invoker=false','security_barrier=true']::text[]
    ) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: public_craftsman_profiles owner/security options changed';
    END IF;

    -- Pin the distinct public broadcast feed as well as its function source.
    -- The customer/provider suspension gates must flow through this exact view.
    IF pg_catalog.to_regclass('public.broadcast_jobs') IS NULL THEN
        RAISE EXCEPTION 'DEPENDENCY_ERROR: public.broadcast_jobs view is missing';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.btrim(
            pg_catalog.regexp_replace(
                pg_catalog.regexp_replace(
                    pg_catalog.pg_get_viewdef('public.broadcast_jobs'::regclass, true),
                    '[[:space:]]+', ' ', 'g'
                ),
                '\m(public|private)\.', '', 'g'
            )
        )
    ) INTO v_hash;

    IF pg_catalog.right(v_hash, 1) = ';' THEN
        v_hash := pg_catalog.left(v_hash, pg_catalog.length(v_hash) - 1);
    END IF;

    IF v_hash IS DISTINCT FROM
       $broadcast_view_expected$select job_id as id, craft_id, region_id, description, budget_text, published_at, expires_at, distance_bucket_meters from get_broadcast_job_cards() c(job_id, craft_id, region_id, description, budget_text, published_at, expires_at, distance_bucket_meters)$broadcast_view_expected$
    THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: public.broadcast_jobs definition=%', v_hash;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        WHERE c.oid='public.broadcast_jobs'::regclass
          AND c.relowner='postgres'::regrole
          AND c.relkind='v'
          AND c.reloptions @> ARRAY['security_invoker=false','security_barrier=true']::text[]
    ) THEN
        RAISE EXCEPTION 'SOURCE_DRIFT: public.broadcast_jobs owner/security options changed';
    END IF;

    IF NOT has_table_privilege('authenticated','public.broadcast_jobs','SELECT')
       OR NOT has_table_privilege('service_role','public.broadcast_jobs','SELECT')
       OR has_table_privilege('anon','public.broadcast_jobs','SELECT')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_class acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.relacl, pg_catalog.acldefault('r', acl_obj.relowner))) acl_entry WHERE acl_obj.oid = 'public.broadcast_jobs'::regclass AND acl_entry.grantee = 0)
    THEN
        RAISE EXCEPTION 'ACL_DRIFT: public.broadcast_jobs effective SELECT boundary changed';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid='public.matches'::regclass AND c.relrowsecurity IS TRUE)
       OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid='public.match_chat_messages'::regclass AND c.relrowsecurity IS TRUE)
       OR has_table_privilege('authenticated','public.matches','INSERT')
       OR has_table_privilege('authenticated','public.matches','UPDATE')
       OR has_table_privilege('authenticated','public.matches','DELETE')
       OR has_table_privilege('anon','public.matches','INSERT')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_class acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.relacl, pg_catalog.acldefault('r', acl_obj.relowner))) acl_entry WHERE acl_obj.oid = 'public.matches'::regclass AND acl_entry.grantee = 0)
       OR has_table_privilege('authenticated','public.match_chat_messages','INSERT')
       OR has_table_privilege('authenticated','public.match_chat_messages','UPDATE')
       OR has_table_privilege('authenticated','public.match_chat_messages','DELETE')
       OR has_table_privilege('anon','public.match_chat_messages','INSERT')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_class acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.relacl, pg_catalog.acldefault('r', acl_obj.relowner))) acl_entry WHERE acl_obj.oid = 'public.match_chat_messages'::regclass AND acl_entry.grantee = 0)
       OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy pol
          WHERE pol.polrelid IN ('public.matches'::regclass,'public.match_chat_messages'::regclass)
            AND pol.polcmd IN ('a','w','d','*')
            AND (pol.polroles @> ARRAY['authenticated'::regrole::oid]
                 OR pol.polroles @> ARRAY[0::oid])
       )
    THEN
        RAISE EXCEPTION 'ACL_DRIFT: direct API writes to matches/chat must remain blocked; route through canonical server operations';
    END IF;

END;
$preflight$;
-- ============================================================================
-- 1. ACCOUNT STATUS MODEL
-- ============================================================================
CREATE TYPE public.account_status AS ENUM (
    'ACTIVE',
    'SUSPENDED'
);
-- Match the established owner of public enums in the pre-ACP baseline.
ALTER TYPE public.account_status OWNER TO postgres;
ALTER TABLE public.profiles
    ADD COLUMN account_status public.account_status NOT NULL DEFAULT 'ACTIVE',
    ADD COLUMN suspension_reason text,
    ADD COLUMN suspended_at timestamptz;
ALTER TABLE public.profiles
    ADD CONSTRAINT profiles_suspension_state_consistency
    CHECK (
        (
            account_status = 'SUSPENDED'
            AND suspension_reason IS NOT NULL
            AND btrim(suspension_reason) <> ''
            AND suspended_at IS NOT NULL
        )
        OR
        (
            account_status = 'ACTIVE'
            AND suspension_reason IS NULL
            AND suspended_at IS NULL
        )
    );
COMMENT ON COLUMN public.profiles.account_status
IS 'Server-authoritative operational account state for customer/provider accounts. Independent from KYC state.';
COMMENT ON COLUMN public.profiles.suspension_reason
IS 'Current user-visible account suspension reason. Historical decisions remain in audit_logs.';
COMMENT ON COLUMN public.profiles.suspended_at
IS 'Server-generated timestamp of the current account suspension. NULL when ACTIVE.';
-- ============================================================================
-- 2. INTERNAL ADMIN STATUS-WRITE CONTEXT
-- ============================================================================
CREATE TABLE private.admin_account_status_write_contexts (
    backend_pid integer NOT NULL,
    actor_id uuid NOT NULL,
    target_user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
ALTER TABLE private.admin_account_status_write_contexts
    OWNER TO postgres;
REVOKE ALL ON private.admin_account_status_write_contexts
FROM PUBLIC, anon, authenticated, service_role;
-- ============================================================================
-- 3. WRITE FENCE — account status can change only through the canonical Admin
--    operation (or a trusted server context where auth.uid() is NULL).
-- ============================================================================
CREATE OR REPLACE FUNCTION private.enforce_account_status_write_fence()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN NEW;
    END IF;

    IF NEW.account_status IS NOT DISTINCT FROM OLD.account_status
       AND NEW.suspension_reason IS NOT DISTINCT FROM OLD.suspension_reason
       AND NEW.suspended_at IS NOT DISTINCT FROM OLD.suspended_at
    THEN
        RETURN NEW;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM private.admin_account_status_write_contexts c
        WHERE c.backend_pid = pg_catalog.pg_backend_pid()
          AND c.actor_id = auth.uid()
          AND c.target_user_id = OLD.id
        ORDER BY c.created_at DESC
        LIMIT 1
    ) THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION
        'ACCOUNT_STATUS_CONTROLLED: Account status can only be changed by the canonical Admin account operation';
END;
$function$;
ALTER FUNCTION private.enforce_account_status_write_fence()
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.enforce_account_status_write_fence()
FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_profiles_account_status_write_fence
BEFORE UPDATE ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION private.enforce_account_status_write_fence();
-- INSERT fence: authenticated callers may only create a profile in ACTIVE
-- state. Suspension is a separate Admin-controlled transition.
CREATE OR REPLACE FUNCTION private.enforce_account_status_insert_fence()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN NEW;
    END IF;

    IF NEW.account_status IS DISTINCT FROM 'ACTIVE'
       OR NEW.suspension_reason IS NOT NULL
       OR NEW.suspended_at IS NOT NULL
    THEN
        RAISE EXCEPTION
            'ACCOUNT_STATUS_INSERT_CONTROLLED: New profiles must be created ACTIVE; suspension is an Admin-controlled transition';
    END IF;

    RETURN NEW;
END;
$function$;
ALTER FUNCTION private.enforce_account_status_insert_fence()
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.enforce_account_status_insert_fence()
FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_profiles_account_status_insert_fence
BEFORE INSERT ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION private.enforce_account_status_insert_fence();
-- A suspended customer must not bypass the canonical publish RPC by creating
-- a new DRAFT directly through the jobs INSERT policy. Lock the customer row to
-- serialize this attempt with the Admin's status transition. Trusted backend
-- contexts (auth.uid() IS NULL) remain privileged, consistent with existing
-- server-only profile write fences; client insert authorization still remains
-- subject to jobs_insert_own RLS.
CREATE OR REPLACE FUNCTION private.enforce_active_customer_job_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_status public.account_status;
BEGIN
    -- Trusted backend context has no JWT subject and follows the existing
    -- server-side write contract. Any authenticated/JWT context must be checked
    -- against the NEW customer row even if RLS or a future policy change would
    -- otherwise permit a mismatched customer_id.
    IF auth.uid() IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT p.account_status
    INTO v_status
    FROM public.profiles p
    WHERE p.id = NEW.customer_id
      AND p.role = 'customer'
    FOR UPDATE;

    IF v_status IS DISTINCT FROM 'ACTIVE' THEN
        RAISE EXCEPTION
            'ACCOUNT_SUSPENDED: Suspended customers cannot create new requests';
    END IF;

    RETURN NEW;
END;
$function$;
ALTER FUNCTION private.enforce_active_customer_job_insert()
OWNER TO postgres;
REVOKE ALL ON FUNCTION private.enforce_active_customer_job_insert()
FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_jobs_active_customer_insert_fence
BEFORE INSERT ON public.jobs
FOR EACH ROW
EXECUTE FUNCTION private.enforce_active_customer_job_insert();
-- ============================================================================
-- 4. CANONICAL ADMIN SUSPEND / REACTIVATE RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_set_account_status(
    p_user_id uuid,
    p_action text,
    p_reason text,
    p_internal_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_actor_id uuid := auth.uid();
    v_current_status public.account_status;
    v_role public.user_role;
    v_target_reason text;
    v_target_suspended_at timestamptz;
    v_prior_suspension_reason text;
    v_prior_suspended_at timestamptz;
    v_reactivated_at timestamptz;
    v_dedupe_key text;
    v_notification_count integer;
BEGIN
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'AUTH_REQUIRED: Account status administration requires authentication';
    END IF;

    p_action := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_action, '')));
    IF p_reason IS NOT NULL THEN
        p_reason := pg_catalog.btrim(p_reason);
    END IF;
    IF p_internal_note IS NOT NULL THEN
        p_internal_note := pg_catalog.btrim(p_internal_note);
        IF p_internal_note = '' THEN
            p_internal_note := NULL;
        END IF;
    END IF;

    IF private.auth_is_admin() IS NOT TRUE THEN
        RAISE EXCEPTION 'FORBIDDEN: Account status administration requires an active AAL2 Admin';
    END IF;

    IF p_user_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_USER_ID: Target user id must not be null';
    END IF;

    IF p_action NOT IN ('SUSPEND','REACTIVATE') THEN
        RAISE EXCEPTION 'INVALID_ACTION: action must be SUSPEND or REACTIVATE';
    END IF;

    IF p_reason IS NULL OR pg_catalog.btrim(p_reason) = '' THEN
        RAISE EXCEPTION 'INVALID_REASON: A visible reason is required';
    END IF;

    IF pg_catalog.char_length(p_reason) > 1000 THEN
        RAISE EXCEPTION 'INVALID_REASON: Reason exceeds 1000 characters';
    END IF;

    IF p_internal_note IS NOT NULL AND pg_catalog.char_length(p_internal_note) > 2000 THEN
        RAISE EXCEPTION 'INVALID_INTERNAL_NOTE: Internal note exceeds 2000 characters';
    END IF;

    IF p_user_id = v_actor_id THEN
        RAISE EXCEPTION 'FORBIDDEN_SELF_ACTION: Admin cannot suspend or reactivate itself';
    END IF;

    SELECT p.account_status, p.role, p.suspension_reason, p.suspended_at
    INTO v_current_status, v_role, v_prior_suspension_reason, v_prior_suspended_at
    FROM public.profiles p
    WHERE p.id = p_user_id
      AND p.role IN ('customer','craftsman')
    FOR UPDATE;

    IF v_current_status IS NULL THEN
        RAISE EXCEPTION 'USER_NOT_FOUND_OR_UNSUPPORTED_ROLE: Target must be a customer or craftsman account';
    END IF;

    -- Idempotent replay: repeating the same terminal intent produces no second
    -- mutation or notification. A different action continues into the transition.
    IF p_action = 'SUSPEND'
       AND v_current_status = 'SUSPENDED' THEN
        IF p_reason IS DISTINCT FROM (
            SELECT p2.suspension_reason FROM public.profiles p2 WHERE p2.id=p_user_id
        ) THEN
            RAISE EXCEPTION
                'ACCOUNT_ALREADY_SUSPENDED: A different suspension reason is already active; reactivate first before issuing a new suspension decision';
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'result','ok', 'status','SUSPENDED', 'user_id',p_user_id,
            'idempotent_replay',true, 'reason',
            (SELECT p2.suspension_reason FROM public.profiles p2 WHERE p2.id=p_user_id)
        );
    END IF;

    IF p_action = 'REACTIVATE'
       AND v_current_status = 'ACTIVE' THEN
        RETURN pg_catalog.jsonb_build_object(
            'result','ok', 'status','ACTIVE', 'user_id',p_user_id,
            'idempotent_replay',true
        );
    END IF;

    INSERT INTO private.admin_account_status_write_contexts(
        backend_pid, actor_id, target_user_id
    ) VALUES (
        pg_catalog.pg_backend_pid(), v_actor_id, p_user_id
    );

    IF p_action = 'SUSPEND' THEN
        UPDATE public.profiles
        SET
            account_status = 'SUSPENDED',
            suspension_reason = pg_catalog.btrim(p_reason),
            suspended_at = pg_catalog.clock_timestamp()
        WHERE id = p_user_id;

        SELECT p.suspension_reason, p.suspended_at
        INTO v_target_reason, v_target_suspended_at
        FROM public.profiles p
        WHERE p.id = p_user_id;

        v_dedupe_key := 'ACCOUNT_SUSPENDED:' || p_user_id::text || ':' ||
                        pg_catalog.to_char(v_target_suspended_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS');

        INSERT INTO public.audit_logs(
            actor_id, action, entity_type, entity_id, payload, reason
        ) VALUES (
            v_actor_id,
            'ACCOUNT_SUSPENDED',
            'account',
            p_user_id,
            pg_catalog.jsonb_build_object(
                'previous_status','ACTIVE',
                'new_status','SUSPENDED',
                'target_role',v_role,
                'suspended_at',v_target_suspended_at,
                'internal_note',p_internal_note
            ),
            pg_catalog.btrim(p_reason)
        );

        SELECT private.enqueue_notification(
            ARRAY[p_user_id],
            'ACCOUNT_SUSPENDED',
            'تم إيقاف حسابك',
            'تم إيقاف حسابك. السبب: ' || pg_catalog.btrim(p_reason) || '. للاستفسار أو الاعتراض تواصل مع الدعم.',
            NULL,
            v_dedupe_key,
            pg_catalog.jsonb_build_object(
                'account_status','SUSPENDED',
                'reason',pg_catalog.btrim(p_reason),
                'suspended_at',v_target_suspended_at
            )
        ) INTO v_notification_count;

        DELETE FROM private.admin_account_status_write_contexts
        WHERE backend_pid = pg_catalog.pg_backend_pid()
          AND actor_id = v_actor_id
          AND target_user_id = p_user_id;

        RETURN pg_catalog.jsonb_build_object(
            'result','ok', 'status','SUSPENDED', 'user_id',p_user_id,
            'reason',v_target_reason, 'suspended_at',v_target_suspended_at,
            'notification_rows_created',v_notification_count,
            'idempotent_replay',false
        );
    END IF;

    -- REACTIVATE
    v_reactivated_at := pg_catalog.clock_timestamp();

    UPDATE public.profiles
    SET
        account_status = 'ACTIVE',
        suspension_reason = NULL,
        suspended_at = NULL
    WHERE id = p_user_id;

    INSERT INTO public.audit_logs(
        actor_id, action, entity_type, entity_id, payload, reason
    ) VALUES (
        v_actor_id,
        'ACCOUNT_REACTIVATED',
        'account',
        p_user_id,
        pg_catalog.jsonb_build_object(
            'previous_status','SUSPENDED',
            'new_status','ACTIVE',
            'target_role',v_role,
            'previous_suspension_reason',v_prior_suspension_reason,
            'previously_suspended_at',v_prior_suspended_at,
            'reactivated_at',v_reactivated_at,
            'internal_note',p_internal_note
        ),
        pg_catalog.btrim(p_reason)
    );

    SELECT private.enqueue_notification(
        ARRAY[p_user_id],
        'ACCOUNT_REACTIVATED',
        'تمت إعادة تفعيل حسابك',
        'تمت إعادة تفعيل حسابك ويمكنك المتابعة.',
        NULL,
        'ACCOUNT_REACTIVATED:' || p_user_id::text || ':' || pg_catalog.clock_timestamp()::text,
        pg_catalog.jsonb_build_object(
            'account_status','ACTIVE',
            'reactivated_at',v_reactivated_at
        )
    ) INTO v_notification_count;

    DELETE FROM private.admin_account_status_write_contexts
    WHERE backend_pid = pg_catalog.pg_backend_pid()
      AND actor_id = v_actor_id
      AND target_user_id = p_user_id;

    RETURN pg_catalog.jsonb_build_object(
        'result','ok', 'status','ACTIVE', 'user_id',p_user_id,
        'notification_rows_created',v_notification_count,
        'idempotent_replay',false
    );
END;
$function$;
ALTER FUNCTION public.admin_set_account_status(uuid,text,text,text)
OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_set_account_status(uuid,text,text,text)
FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_set_account_status(uuid,text,text,text)
TO authenticated;
-- ============================================================================
-- 5. NOTIFICATION TYPE EXPANSION
-- Preflight requires the existing known-type constraint because the migration
-- deliberately reconstructs it rather than silently changing an unknown object.
-- ============================================================================
ALTER TABLE public.notifications
DROP CONSTRAINT notifications_type_known;
ALTER TABLE public.notifications
ADD CONSTRAINT notifications_type_known
CHECK (
    notification_type = ANY (ARRAY[
        'MATCH_CREATED'::text,
        'JOB_EXPIRED'::text,
        'JOB_AVAILABLE'::text,
        'KYC_SUBMITTED'::text,
        'KYC_REJECTED'::text,
        'KYC_APPROVED'::text,
        'KYC_SUSPENDED'::text,
        'CORRECTION_REQUIRED'::text,
        'KYC_RESUBMITTED'::text,
        'ACCOUNT_SUSPENDED'::text,
        'ACCOUNT_REACTIVATED'::text
    ])
);
-- ============================================================================
-- 6. CRITICAL PUSH ALLOWLIST — replace from source, adding the two account
--    lifecycle notification types.
-- ============================================================================
CREATE OR REPLACE FUNCTION private.critical_push_notification_types() RETURNS text[]
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
    SELECT ARRAY[
        'MATCH_CREATED',
        'JOB_EXPIRED',
        'JOB_AVAILABLE',
        'KYC_SUBMITTED',
        'KYC_REJECTED',
        'KYC_APPROVED',
        'KYC_SUSPENDED',
        'CORRECTION_REQUIRED',
        'ACCOUNT_SUSPENDED',
        'ACCOUNT_REACTIVATED'
    ]::text[];
$$;
ALTER FUNCTION private.critical_push_notification_types()
OWNER TO postgres;
-- ============================================================================
-- 7. AUTHORITATIVE OPERATION ENFORCEMENT — source-preserving replacements
-- Existing runtime functions are reconstructed with CREATE OR REPLACE. Their
-- established failure envelopes remain intact; ACCOUNT_SUSPENDED is added only
-- as a known business error to the relevant envelopes.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.publish_job_with_reservation(p_job_id uuid, p_idempotency_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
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

    -- Fresh-operation account-status gate. It is deliberately after the
    -- durable idempotency replay path: retries of an already committed publish
    -- remain readable/recoverable after suspension, but no new publish is allowed.
    PERFORM 1
    FROM public.profiles p
    WHERE p.id = v_customer_id
      AND p.role = 'customer'
      AND p.account_status = 'ACTIVE'
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'ACCOUNT_SUSPENDED: Suspended customers cannot publish new requests';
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
                'ACCOUNT_SUSPENDED',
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
$_$;
ALTER FUNCTION public.publish_job_with_reservation(uuid,text)
OWNER TO postgres;
CREATE OR REPLACE FUNCTION private.get_broadcast_eligible_craftsmen(p_job_ids uuid[] DEFAULT NULL::uuid[], p_craftsman_id uuid DEFAULT NULL::uuid, p_scope_all_craftsmen boolean DEFAULT false, p_strict boolean DEFAULT false) RETURNS TABLE(job_id uuid, craftsman_id uuid, distance_meters double precision, available_balance numeric, promotion_credit_id uuid, promotion_coverage_amount numeric, net_craftsman_fee numeric)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
DECLARE
    v_fee_setting    jsonb;
    v_fee_raw        numeric;
    v_craftsman_fee  numeric(12,2);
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
        JOIN public.profiles customer_profile
          ON customer_profile.id = j.customer_id
         AND customer_profile.role = 'customer'
         AND customer_profile.account_status = 'ACTIVE'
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
                cp.custom_match_radius_meters::double precision
            )
        JOIN public.profiles pr
          ON pr.id = cp.id
         AND pr.role = 'craftsman'
         AND pr.account_status = 'ACTIVE'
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
$_$;
ALTER FUNCTION private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)
OWNER TO postgres;
CREATE OR REPLACE FUNCTION private.accept_job_match_core(p_job_id uuid, p_idempotency_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
DECLARE
    -- Caller
    v_caller_id   UUID := auth.uid();
    v_caller_role public.user_role;
    v_caller_account_status public.account_status;
    v_customer_account_status public.account_status;

    -- Job (locked)
    v_job_status         public.job_status;
    v_job_customer_id    UUID;
    v_job_craft_id       UUID;
    v_job_region_id      UUID;
    v_job_reservation_id UUID;
    v_job_location       public.geometry;
    v_job_expires_at     TIMESTAMPTZ;

    -- Reservation (customer-side snapshot, locked)
    v_reservation_status  public.reservation_status;
    v_reservation_wallet  UUID;
    v_customer_fee        NUMERIC(12,2);
    v_customer_coverage   NUMERIC(12,2);
    v_customer_credit_id  UUID;
    v_check_status        public.reservation_status;

    -- Craftsman
    v_craftsman_wallet_id  UUID;
    v_craftsman_state      public.kyc_status;
    v_craftsman_available  BOOLEAN;
    v_craftsman_craft_id   UUID;
    v_craftsman_base_location public.geometry;
    v_craftsman_book       NUMERIC(12,2);
    v_craftsman_reserved   NUMERIC(12,2);
    v_craftsman_available_balance NUMERIC(12,2);

    -- Configuration (MVCC reads)
    v_fee_setting    JSONB;
    v_comm_setting   JSONB;
    v_craftsman_fee_raw NUMERIC;
    v_craftsman_fee     NUMERIC(12,2);
    v_craftsman_radius_meters DOUBLE PRECISION;
    v_communication_window_until TIMESTAMPTZ;

    -- Craftsman credit (CREDIT stage)
    v_craftsman_credit_id     UUID;
    v_craftsman_credit_amount NUMERIC(12,2);
    v_craftsman_coverage      NUMERIC(12,2) := 0.00;
    v_net_craftsman_fee       NUMERIC(12,2);

    -- Entities
    v_match_id     UUID;
    v_matched_at   TIMESTAMPTZ;
    v_operation_id UUID;

    -- Replay / collision
    v_existing_op RECORD;
    v_match_row   RECORD;

    -- Error envelope
    v_error_code TEXT;
BEGIN
    -- ========================================================================
    -- A. BASIC INPUT / AUTH
    -- ========================================================================
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION 'AUTH_REQUIRED: Operation requires authentication';
    END IF;

    IF p_job_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_JOB_ID: Job id must not be null';
    END IF;

    IF p_idempotency_key IS NULL
       OR btrim(p_idempotency_key) = '' THEN
        RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY: Idempotency key must not be blank';
    END IF;

    IF char_length(p_idempotency_key) > 255 THEN
        RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY: Idempotency key exceeds 255 characters';
    END IF;

    -- ========================================================================
    -- B. ROLE VERIFICATION (craftsman only — Spec E.1)
    -- ========================================================================
    SELECT p.role
    INTO v_caller_role
    FROM public.profiles p
    WHERE p.id = v_caller_id;

    IF v_caller_role IS DISTINCT FROM 'craftsman' THEN
        RAISE EXCEPTION
            'FORBIDDEN_ROLE: Only craftsmen can accept jobs (role: %)',
            v_caller_role;
    END IF;

    -- ========================================================================
    -- C. LOCK + VERIFY JOB  (LOCK STAGE 1: JOB)
    -- ========================================================================
    -- Serializes all accepts (and publishes) against the same job; this is
    -- what makes First-Valid-Accept deterministic.
    SELECT
        j.status,
        j.customer_id,
        j.craft_id,
        j.region_id,
        j.reservation_id,
        j.location,
        j.expires_at
    INTO
        v_job_status,
        v_job_customer_id,
        v_job_craft_id,
        v_job_region_id,
        v_job_reservation_id,
        v_job_location,
        v_job_expires_at
    FROM public.jobs j
    WHERE j.id = p_job_id
    FOR UPDATE;

    IF v_job_status IS NULL THEN
        RAISE EXCEPTION 'JOB_NOT_FOUND: Job % does not exist', p_job_id;
    END IF;

    -- ========================================================================
    -- D. IDEMPOTENCY REPLAY CHECK — AFTER JOB LOCK
    -- ========================================================================
    SELECT
        fo.id,
        fo.operation_type,
        fo.job_id,
        fo.match_id,
        fo.reservation_id
    INTO v_existing_op
    FROM public.financial_operations fo
    WHERE fo.idempotency_key = p_idempotency_key
    LIMIT 1;

    IF v_existing_op.id IS NOT NULL THEN
        IF v_existing_op.operation_type = 'MATCH'
           AND v_existing_op.job_id = p_job_id
           AND v_existing_op.match_id IS NOT NULL THEN

            SELECT
                m.id,
                m.matched_at,
                m.craftsman_id,
                m.customer_id,
                m.customer_fee,
                m.craftsman_fee,
                m.customer_promotion_coverage_amount,
                m.customer_promotion_credit_id,
                m.craftsman_promotion_coverage_amount,
                m.craftsman_promotion_credit_id
            INTO v_match_row
            FROM public.matches m
            WHERE m.id = v_existing_op.match_id;

            IF v_match_row.id IS NULL THEN
                RAISE EXCEPTION
                    'IDEMPOTENCY_STATE_ERROR: Existing match % cannot be loaded',
                    v_existing_op.match_id;
            END IF;

            -- The key must belong to THIS craftsman's accept.
            IF v_match_row.craftsman_id IS DISTINCT FROM v_caller_id THEN
                RAISE EXCEPTION
                    'IDEMPOTENCY_KEY_COLLISION: Key already used for a different operation or job';
            END IF;

            -- Informational communication window (fail-open to NULL).
            SELECT ps.value
            INTO v_comm_setting
            FROM public.platform_settings ps
            WHERE ps.key = 'communication_window_hours';

            IF v_comm_setting IS NOT NULL
               AND (v_comm_setting #>> '{}') ~ '^[0-9]+$' THEN
                v_communication_window_until :=
                    v_match_row.matched_at
                    + make_interval(hours => (v_comm_setting #>> '{}')::INT);
            END IF;

            RETURN jsonb_build_object(
                'result', 'ok',
                'match_id', v_match_row.id,
                'job_id', p_job_id,
                'status', 'MATCHED',
                'customer_fee', v_match_row.customer_fee,
                'customer_promotion_coverage_amount',
                    v_match_row.customer_promotion_coverage_amount,
                'customer_promotion_credit_id',
                    v_match_row.customer_promotion_credit_id,
                'craftsman_fee', v_match_row.craftsman_fee,
                'craftsman_promotion_coverage_amount',
                    v_match_row.craftsman_promotion_coverage_amount,
                'craftsman_promotion_credit_id',
                    v_match_row.craftsman_promotion_credit_id,
                'craftsman_net_fee',
                    v_match_row.craftsman_fee
                    - v_match_row.craftsman_promotion_coverage_amount,
                'matched_at', v_match_row.matched_at,
                'communication_window_until', v_communication_window_until,
                'reservation_id', v_existing_op.reservation_id,
                'idempotent_replay', true
            );
        ELSE
            RAISE EXCEPTION
                'IDEMPOTENCY_KEY_COLLISION: Key already used for a different operation or job';
        END IF;
    END IF;

    -- Suspension applies to fresh Match creation, not replay of an already
    -- committed Match. Lock order stays JOB -> CALLER PROFILE -> CUSTOMER PROFILE
    -- so a concurrent Admin decision cannot race a new Accept past this boundary.
    SELECT p.account_status
    INTO v_caller_account_status
    FROM public.profiles p
    WHERE p.id = v_caller_id
      AND p.role = 'craftsman'
    FOR UPDATE;

    IF v_caller_account_status IS DISTINCT FROM 'ACTIVE' THEN
        RAISE EXCEPTION
            'ACCOUNT_SUSPENDED: Suspended providers cannot accept new requests';
    END IF;

    SELECT p.account_status
    INTO v_customer_account_status
    FROM public.profiles p
    WHERE p.id = v_job_customer_id
      AND p.role = 'customer'
    FOR UPDATE;

    IF v_customer_account_status IS DISTINCT FROM 'ACTIVE' THEN
        RAISE EXCEPTION
            'ACCOUNT_SUSPENDED: Suspended customer requests cannot produce new Matches';
    END IF;

    -- ========================================================================
    -- E. STATE GATES (fresh attempt)
    -- ========================================================================
    -- Losers of the race (job already MATCHED by the first valid accept)
    -- land here: INVALID_JOB_STATE, zero fees, zero data (Spec E.1).
    IF v_job_status <> 'OPEN' THEN
        RAISE EXCEPTION
            'INVALID_JOB_STATE: Only OPEN jobs can be accepted (current: %)',
            v_job_status;
    END IF;

    -- The sweeper (Part 3) may not have run yet; the RPC rejects on its own.
    IF v_job_expires_at <= now() THEN
        RAISE EXCEPTION
            'JOB_WINDOW_EXPIRED: The job''s open window has ended without a match';
    END IF;

    -- OPEN guarantees a bound reservation (001 CHECK); defensive assertion.
    IF v_job_reservation_id IS NULL THEN
        RAISE EXCEPTION
            'INTERNAL_MATCH_STATE_ERROR: OPEN job % has no bound reservation',
            p_job_id;
    END IF;

    -- ========================================================================
    -- F. READ CONFIGURATION (MVCC — SETTINGS ARE NEVER LOCKED)
    -- ========================================================================
    SELECT ps.value
    INTO v_fee_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'match_fee_craftsman_egp';

    IF v_fee_setting IS NULL
       OR (v_fee_setting #>> '{}') !~ '^[0-9]+(\.[0-9]+)?$' THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: platform setting match_fee_craftsman_egp is missing or invalid';
    END IF;

    v_craftsman_fee_raw := (v_fee_setting #>> '{}')::NUMERIC;

    IF v_craftsman_fee_raw < 0
       OR v_craftsman_fee_raw > 9999999999.99
       OR round(v_craftsman_fee_raw, 2) <> v_craftsman_fee_raw THEN
        RAISE EXCEPTION
            'CONFIG_ERROR: match_fee_craftsman_egp must be a non-negative NUMERIC(12,2) value';
    END IF;

    v_craftsman_fee := v_craftsman_fee_raw::NUMERIC(12, 2);
    -- ========================================================================
    -- G. LOCK CUSTOMER WALLET  (LOCK STAGE 2)
    -- ========================================================================
    SELECT w.id
    INTO v_reservation_wallet
    FROM public.wallets w
    WHERE w.user_id = v_job_customer_id
    FOR UPDATE;

    IF v_reservation_wallet IS NULL THEN
        RAISE EXCEPTION
            'WALLET_NOT_FOUND: Operational wallet for the job customer % does not exist',
            v_job_customer_id;
    END IF;

    -- ========================================================================
    -- H. LOCK CRAFTSMAN WALLET + DERIVE BALANCES  (LOCK STAGE 3)
    -- ========================================================================
    -- PERFORMANCE WATCHPOINT (W1/W2 apply here too): the two SUMs below scan
    -- the craftsman's ledger (and, defensively, any ACTIVE reservations on
    -- that wallet — always zero for craftsmen under the locked role model).
    -- Ledger-is-source-of-truth; remediation is evidence-gated.
    SELECT w.id
    INTO v_craftsman_wallet_id
    FROM public.wallets w
    WHERE w.user_id = v_caller_id
    FOR UPDATE;

    IF v_craftsman_wallet_id IS NULL THEN
        RAISE EXCEPTION
            'WALLET_NOT_FOUND: Operational wallet for craftsman % does not exist',
            v_caller_id;
    END IF;

    SELECT COALESCE(SUM(wl.amount), 0.00)
    INTO v_craftsman_book
    FROM public.wallet_ledgers wl
    WHERE wl.wallet_id = v_craftsman_wallet_id;

    SELECT COALESCE(SUM(cr.amount), 0.00)
    INTO v_craftsman_reserved
    FROM public.customer_reservations cr
    WHERE cr.wallet_id = v_craftsman_wallet_id
      AND cr.status = 'ACTIVE';

    v_craftsman_available_balance := v_craftsman_book - v_craftsman_reserved;

    -- ========================================================================
    -- I. LOCK RESERVATION  (LOCK STAGE 4)
    -- ========================================================================
    SELECT
        cr.status,
        cr.customer_id,
        cr.wallet_id,
        cr.gross_amount,
        cr.promotion_coverage_amount,
        cr.promotion_credit_id
    INTO
        v_reservation_status,
        v_job_customer_id,   -- defensive re-read; must equal the job customer
        v_reservation_wallet,
        v_customer_fee,
        v_customer_coverage,
        v_customer_credit_id
    FROM public.customer_reservations cr
    WHERE cr.id = v_job_reservation_id
    FOR UPDATE;

    IF v_reservation_status IS NULL THEN
        RAISE EXCEPTION
            'INTERNAL_MATCH_STATE_ERROR: Bound reservation % does not exist',
            v_job_reservation_id;
    END IF;

    -- OPEN + our job lock imply ACTIVE (001 state machines); defensive.
    IF v_reservation_status <> 'ACTIVE' THEN
        RAISE EXCEPTION
            'INTERNAL_MATCH_STATE_ERROR: Reservation for OPEN job % is % (expected ACTIVE)',
            p_job_id, v_reservation_status;
    END IF;

    -- ========================================================================
    -- J. LOCK THE BOUND CUSTOMER CREDIT  (LOCK STAGE 5: CREDIT)
    -- ========================================================================
    IF v_customer_credit_id IS NOT NULL THEN
        PERFORM 1
        FROM public.promotion_credits pc
        WHERE pc.id = v_customer_credit_id
        FOR UPDATE;
    END IF;

    -- ========================================================================
    -- K. ELIGIBILITY RE-VERIFICATION (SPEC E.2, under the job lock)
    -- ========================================================================
    -- Snapshot-style read (no profile row lock): availability/approval are
    -- verified at accept-decision time; financial integrity never depends
    -- on them. Distance via PostGIS with qualified function + geography
    -- casts (path-safe; no geometry operators used).
    SELECT
        cp.kyc_status,
        cp.is_available,
        cp.primary_craft_id,
        cp.base_location,
        cp.custom_match_radius_meters::double precision
    INTO
        v_craftsman_state,
        v_craftsman_available,
        v_craftsman_craft_id,
        v_craftsman_base_location,
        v_craftsman_radius_meters
    FROM public.craftsman_profiles cp
    WHERE cp.id = v_caller_id;

    IF v_craftsman_state IS NULL
       OR v_craftsman_state <> 'APPROVED'
       OR COALESCE(v_craftsman_available, FALSE) = FALSE
       OR v_craftsman_craft_id IS DISTINCT FROM v_job_craft_id
       OR v_craftsman_base_location IS NULL
       OR v_craftsman_radius_meters < 300.00
       OR v_craftsman_radius_meters > 5000.00
       OR NOT EXISTS (
           SELECT 1
           FROM public.craftsman_work_areas cwa
           WHERE cwa.craftsman_id = v_caller_id
             AND cwa.region_id = v_job_region_id
       )
       OR NOT public.ST_DWithin(
              v_craftsman_base_location::public.geography,
              v_job_location::public.geography,
              v_craftsman_radius_meters
          )
    THEN
        RAISE EXCEPTION
            'CRAFTSMAN_NOT_ELIGIBLE: Craftsman does not meet the eligibility boundary for this job';
    END IF;

    -- ========================================================================
    -- L. SELECT CRAFTSMAN CREDIT (CREDIT STAGE — child lock on the campaign)
    -- ========================================================================
    -- Spec F.4 order: normal fee -> check credits -> cover the eligible
    -- side without deduction -> record usage -> prevent reuse. The credit
    -- is used NOW, so campaign + own expiry are validated NOW. Skipped
    -- entirely when the configured fee is 0 (nothing to cover).
    IF v_craftsman_fee > 0 THEN
        SELECT
            pc.id,
            pc.amount
        INTO
            v_craftsman_credit_id,
            v_craftsman_credit_amount
        FROM public.promotion_credits pc
        JOIN public.promotions p
          ON p.id = pc.promotion_id
        WHERE pc.user_id = v_caller_id
          AND pc.status = 'ACTIVE'
          AND (pc.expires_at IS NULL OR pc.expires_at >= now())
          AND p.status = 'ACTIVE'
          AND p.starts_at <= now()
          AND (p.ends_at IS NULL OR p.ends_at >= now())
          AND p.applies_to IN ('CRAFTSMAN', 'BOTH')
          AND NOT EXISTS (
              SELECT 1
              FROM public.customer_reservations cr
              WHERE cr.promotion_credit_id = pc.id
                AND cr.status = 'ACTIVE'
          )
        ORDER BY
            CASE WHEN pc.amount >= v_craftsman_fee THEN 0 ELSE 1 END,
            ABS(pc.amount - v_craftsman_fee),
            pc.created_at,
            pc.id
        LIMIT 1
        FOR UPDATE OF pc, p;

        IF v_craftsman_credit_id IS NOT NULL THEN
            v_craftsman_coverage := LEAST(
                v_craftsman_fee,
                v_craftsman_credit_amount
            );
        END IF;
    END IF;

    v_net_craftsman_fee := v_craftsman_fee - v_craftsman_coverage;

    IF v_net_craftsman_fee < 0 THEN
        RAISE EXCEPTION
            'INTERNAL_MATCH_STATE_ERROR: Net craftsman fee became negative';
    END IF;

    -- ========================================================================
    -- M. CRAFTSMAN BALANCE CHECK (loser pays nothing — Spec F.3 / E.1)
    -- ========================================================================
    IF v_craftsman_available_balance < v_net_craftsman_fee THEN
        RAISE EXCEPTION
            'INSUFFICIENT_AVAILABLE_BALANCE: Available balance (% EGP) is less than the required match fee after promotion coverage (% EGP)',
            v_craftsman_available_balance,
            v_net_craftsman_fee;
    END IF;

    -- ========================================================================
    -- N. INSERT MATCH (fees + per-side snapshot; Spec F.4 history)
    -- ========================================================================
    -- Customer side mirrors the reservation snapshot exactly (RPC-enforced;
    -- documented residual — see header [M-1]). validate_match_participants
    -- fires here and requires the job to still be OPEN.
    INSERT INTO public.matches (
        job_id,
        customer_id,
        craftsman_id,
        customer_fee,
        craftsman_fee,
        customer_promotion_coverage_amount,
        customer_promotion_credit_id,
        craftsman_promotion_coverage_amount,
        craftsman_promotion_credit_id
    ) VALUES (
        p_job_id,
        v_job_customer_id,
        v_caller_id,
        v_customer_fee,
        v_craftsman_fee,
        v_customer_coverage,
        v_customer_credit_id,
        v_craftsman_coverage,
        v_craftsman_credit_id
    )
    RETURNING id, matched_at
    INTO v_match_id, v_matched_at;

    -- ========================================================================
    -- O. CREATE IDEMPOTENT MATCH OPERATION
    -- ========================================================================
    INSERT INTO public.financial_operations (
        idempotency_key,
        operation_type,
        job_id,
        match_id,
        reservation_id
    ) VALUES (
        p_idempotency_key,
        'MATCH',
        p_job_id,
        v_match_id,
        v_job_reservation_id
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO v_operation_id;

    -- DEFENSIVE ASSERTION (C4-rev1 policy): same-key/same-job is fully
    -- serialized by the JOB FOR UPDATE + the replay check; if this ever
    -- fires, the serialization contract is violated. NOT whitelisted ->
    -- re-raises as a real database error (5xx), no audit row, by design.
    IF v_operation_id IS NULL THEN
        SELECT
            fo.id,
            fo.operation_type,
            fo.job_id
        INTO v_existing_op
        FROM public.financial_operations fo
        WHERE fo.idempotency_key = p_idempotency_key
        LIMIT 1;

        IF v_existing_op.id IS NOT NULL
           AND v_existing_op.operation_type = 'MATCH'
           AND v_existing_op.job_id = p_job_id THEN
            RAISE EXCEPTION
                'IDEMPOTENCY_RACE: Invariant violation - match operation appeared after the initial replay check despite the job lock; investigate the serialization contract';
        END IF;

        RAISE EXCEPTION
            'IDEMPOTENCY_KEY_COLLISION: Key already used for a different operation or job';
    END IF;

    -- ========================================================================
    -- P. WALLET LEDGER ROWS (one operation; references mirror it EXACTLY:
    --    job_id + match_id + reservation_id on EVERY row, both wallets)
    -- ========================================================================
    -- Customer side: MATCH_FEE (-gross) + PROMOTION_COVERAGE (+coverage)
    --   => net deduction equals the reserved amount; full coverage nets 0.
    -- Craftsman side: MATCH_FEE (-fee) + PROMOTION_COVERAGE (+coverage).
    IF v_customer_fee > 0 THEN
        INSERT INTO public.wallet_ledgers (
            wallet_id, operation_id, entry_type, amount,
            job_id, match_id, reservation_id, notes
        ) VALUES (
            v_reservation_wallet, v_operation_id, 'MATCH_FEE', -v_customer_fee,
            p_job_id, v_match_id, v_job_reservation_id,
            'Customer match fee (gross snapshot)'
        );
    END IF;

    IF v_customer_coverage > 0 THEN
        INSERT INTO public.wallet_ledgers (
            wallet_id, operation_id, entry_type, amount,
            job_id, match_id, reservation_id, notes
        ) VALUES (
            v_reservation_wallet, v_operation_id, 'PROMOTION_COVERAGE', v_customer_coverage,
            p_job_id, v_match_id, v_job_reservation_id,
            'Customer promotion coverage'
        );
    END IF;

    IF v_craftsman_fee > 0 THEN
        INSERT INTO public.wallet_ledgers (
            wallet_id, operation_id, entry_type, amount,
            job_id, match_id, reservation_id, notes
        ) VALUES (
            v_craftsman_wallet_id, v_operation_id, 'MATCH_FEE', -v_craftsman_fee,
            p_job_id, v_match_id, v_job_reservation_id,
            'Craftsman match fee'
        );
    END IF;

    IF v_craftsman_coverage > 0 THEN
        INSERT INTO public.wallet_ledgers (
            wallet_id, operation_id, entry_type, amount,
            job_id, match_id, reservation_id, notes
        ) VALUES (
            v_craftsman_wallet_id, v_operation_id, 'PROMOTION_COVERAGE', v_craftsman_coverage,
            p_job_id, v_match_id, v_job_reservation_id,
            'Craftsman promotion coverage'
        );
    END IF;

    -- ========================================================================
    -- Q. CONSUME THE CUSTOMER RESERVATION (exactly once)
    -- ========================================================================
    UPDATE public.customer_reservations
    SET status = 'CONSUMED'
    WHERE id = v_job_reservation_id
    RETURNING status INTO v_check_status;

    IF v_check_status IS DISTINCT FROM 'CONSUMED' THEN
        RAISE EXCEPTION
            'INTERNAL_MATCH_STATE_ERROR: Reservation % could not be consumed',
            v_job_reservation_id;
    END IF;

    -- ========================================================================
    -- R. TRANSITION CREDITS TO USED (no campaign recheck — snapshot contract)
    -- ========================================================================
    IF v_customer_credit_id IS NOT NULL THEN
        UPDATE public.promotion_credits
        SET status = 'USED',
            match_id = v_match_id,
            used_at = now()
        WHERE id = v_customer_credit_id
          AND status = 'ACTIVE';

        IF NOT FOUND THEN
            RAISE EXCEPTION
                'INTERNAL_MATCH_STATE_ERROR: Customer credit % was not ACTIVE at consume time',
                v_customer_credit_id;
        END IF;
    END IF;

    IF v_craftsman_credit_id IS NOT NULL THEN
        UPDATE public.promotion_credits
        SET status = 'USED',
            match_id = v_match_id,
            used_at = now()
        WHERE id = v_craftsman_credit_id
          AND status = 'ACTIVE';

        IF NOT FOUND THEN
            RAISE EXCEPTION
                'INTERNAL_MATCH_STATE_ERROR: Craftsman credit % was not ACTIVE at consume time',
                v_craftsman_credit_id;
        END IF;
    END IF;

    -- ========================================================================
    -- S. JOB: OPEN -> MATCHED (match record exists — 001 guard requirement)
    -- ========================================================================
    UPDATE public.jobs
    SET status = 'MATCHED'
    WHERE id = p_job_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'INTERNAL_MATCH_STATE_ERROR: Job % could not transition to MATCHED',
            p_job_id;
    END IF;

    -- ========================================================================
    -- T. AUDIT (SUCCESS)
    -- ========================================================================
    INSERT INTO public.audit_logs (
        actor_id,
        action,
        entity_type,
        entity_id,
        payload
    ) VALUES (
        v_caller_id,
        'MATCH_CREATED',
        'match',
        v_match_id,
        jsonb_build_object(
            'job_id', p_job_id,
            'reservation_id', v_job_reservation_id,
            'operation_id', v_operation_id,
            'customer_id', v_job_customer_id,
            'customer_fee', v_customer_fee,
            'customer_promotion_coverage_amount', v_customer_coverage,
            'customer_promotion_credit_id', v_customer_credit_id,
            'craftsman_fee', v_craftsman_fee,
            'craftsman_promotion_coverage_amount', v_craftsman_coverage,
            'craftsman_promotion_credit_id', v_craftsman_credit_id,
            'craftsman_net_fee', v_net_craftsman_fee,
            'matched_at', v_matched_at,
            'idempotency_key', p_idempotency_key
        )
    );

    -- ========================================================================
    -- U. SUCCESS RESPONSE
    -- ========================================================================
    -- Informational communication window (fail-open to NULL — never blocks
    -- a financially valid match).
    SELECT ps.value
    INTO v_comm_setting
    FROM public.platform_settings ps
    WHERE ps.key = 'communication_window_hours';

    IF v_comm_setting IS NOT NULL
       AND (v_comm_setting #>> '{}') ~ '^[0-9]+$' THEN
        v_communication_window_until :=
            v_matched_at
            + make_interval(hours => (v_comm_setting #>> '{}')::INT);
    END IF;

    RETURN jsonb_build_object(
        'result', 'ok',
        'match_id', v_match_id,
        'job_id', p_job_id,
        'status', 'MATCHED',
        'customer_fee', v_customer_fee,
        'customer_promotion_coverage_amount', v_customer_coverage,
        'customer_promotion_credit_id', v_customer_credit_id,
        'craftsman_fee', v_craftsman_fee,
        'craftsman_promotion_coverage_amount', v_craftsman_coverage,
        'craftsman_promotion_credit_id', v_craftsman_credit_id,
        'craftsman_net_fee', v_net_craftsman_fee,
        'craftsman_available_balance_after',
            v_craftsman_available_balance - v_net_craftsman_fee,
        'matched_at', v_matched_at,
        'communication_window_until', v_communication_window_until,
        'reservation_id', v_job_reservation_id,
        'idempotent_replay', false
    );

-- ============================================================================
-- V. FAILURE HANDLER (Spec L: failed accepts are audited)
-- ============================================================================
-- WHITELIST CONTRACT (Part 1 policy): known business failures return
-- result='error' + a MATCH_ATTEMPT_FAILED audit row (the only surviving
-- effect — zero state change, key NOT consumed). Bug-class codes
-- (INTERNAL_MATCH_STATE_ERROR, IDEMPOTENCY_STATE_ERROR) and the invariant
-- violation IDEMPOTENCY_RACE re-raise as real database errors (5xx) by
-- whitelist ABSENCE. Adding a business code means adding it at the RAISE
-- site AND here.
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
                'ACCOUNT_SUSPENDED',
                'JOB_WINDOW_EXPIRED',
                'INVALID_JOB_STATE',
                'CRAFTSMAN_NOT_ELIGIBLE',
                'INSUFFICIENT_AVAILABLE_BALANCE',
                'CONFIG_ERROR',
                'WALLET_NOT_FOUND',
                'IDEMPOTENCY_KEY_COLLISION'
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
            v_caller_id,
            'MATCH_ATTEMPT_FAILED',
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
$_$;
ALTER FUNCTION private.accept_job_match_core(uuid,text)
OWNER TO postgres;
CREATE OR REPLACE FUNCTION public.send_match_chat_message(p_match_id uuid, p_body text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
    v_caller_id uuid := auth.uid();
    v_customer_id uuid;
    v_craftsman_id uuid;
    v_window_until timestamptz;
    v_message public.match_chat_messages%ROWTYPE;
    v_decision_time timestamptz;
    v_max_length integer;
    v_rate_limit_count integer;
    v_rate_limit_window_seconds integer;
    v_recent_count integer;
BEGIN
    IF v_caller_id IS NULL THEN
        RAISE EXCEPTION
            'AUTH_REQUIRED: Chat message requires authentication';
    END IF;

    IF p_match_id IS NULL THEN
        RAISE EXCEPTION
            'INVALID_MATCH_ID: Match id must not be null';
    END IF;

    IF p_body IS NULL OR pg_catalog.btrim(p_body) = '' THEN
        RAISE EXCEPTION
            'INVALID_MESSAGE_BODY: Message body must not be blank';
    END IF;

    -- Fail fast on stuck locks instead of hanging the client.
    PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
    PERFORM pg_catalog.set_config('statement_timeout', '30s', true);

    v_max_length := private.get_integer_platform_setting(
        'chat_message_max_length',
        1,
        10000
    );

    IF pg_catalog.char_length(p_body) > v_max_length THEN
        RAISE EXCEPTION
            'MESSAGE_TOO_LONG: Message body exceeds the configured maximum of % characters',
            v_max_length;
    END IF;

    v_rate_limit_count := private.get_integer_platform_setting(
        'chat_rate_limit_count',
        1,
        100
    );

    v_rate_limit_window_seconds := private.get_integer_platform_setting(
        'chat_rate_limit_window_seconds',
        1,
        86400
    );

    -- Serialize concurrent sends by the same user for the same Match only.
    -- This makes the rate-limit decision deterministic without introducing a
    -- global lock across all Match Chat traffic.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
            v_caller_id::text || ':' || p_match_id::text,
            0
        )
    );

    SELECT
        m.customer_id,
        m.craftsman_id,
        m.communication_window_until
    INTO
        v_customer_id,
        v_craftsman_id,
        v_window_until
    FROM public.matches m
    WHERE m.id = p_match_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'MATCH_NOT_FOUND: Match % does not exist',
            p_match_id;
    END IF;

    IF v_caller_id IS DISTINCT FROM v_customer_id
       AND v_caller_id IS DISTINCT FROM v_craftsman_id THEN
        RAISE EXCEPTION
            'FORBIDDEN_MATCH_PARTICIPANT: Caller is not a participant in Match %',
            p_match_id;
    END IF;

    -- Account suspension makes this participant's chat read-only.
    -- Lock the profile so a concurrent suspension cannot race a new send.
    PERFORM 1
    FROM public.profiles p
    WHERE p.id = v_caller_id
      AND p.account_status = 'ACTIVE'
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'ACCOUNT_SUSPENDED: Suspended accounts cannot send new chat messages';
    END IF;

    v_decision_time := pg_catalog.clock_timestamp();

    IF v_decision_time >= v_window_until THEN
        RAISE EXCEPTION
            'CHAT_WINDOW_CLOSED: Communication window for Match % has closed',
            p_match_id;
    END IF;

    SELECT count(*)
    INTO v_recent_count
    FROM public.match_chat_messages cm
    WHERE cm.sender_id = v_caller_id
      AND cm.match_id = p_match_id
      AND cm.created_at >=
          v_decision_time - pg_catalog.make_interval(secs => v_rate_limit_window_seconds);

    IF v_recent_count >= v_rate_limit_count THEN
        RAISE EXCEPTION
            'CHAT_RATE_LIMITED: Maximum of % messages per % seconds has been reached',
            v_rate_limit_count,
            v_rate_limit_window_seconds;
    END IF;

    INSERT INTO public.match_chat_messages (
        match_id,
        sender_id,
        body
    )
    VALUES (
        p_match_id,
        v_caller_id,
        p_body
    )
    RETURNING *
    INTO v_message;

    RETURN pg_catalog.jsonb_build_object(
        'result', 'ok',
        'message', pg_catalog.jsonb_build_object(
            'id', v_message.id,
            'match_id', v_message.match_id,
            'sender_id', v_message.sender_id,
            'body', v_message.body,
            'created_at', v_message.created_at
        )
    );
END;
$$;
ALTER FUNCTION public.send_match_chat_message(uuid,text)
OWNER TO postgres;
-- ============================================================================
-- 8. PUBLIC PROVIDER DISCOVERY — approved + active account only
-- ============================================================================
-- REVIEW DRAFT FIX2: fail closed on unexpected table/column grantees and require no non-owner column ACL after hardening.
DO $view_acl_preflight$
DECLARE
    v_view_oid oid;
    v_unexpected_grantees text;
    v_unexpected_column_grantees text;
BEGIN
    v_view_oid := pg_catalog.to_regclass('public.public_craftsman_profiles');
    IF v_view_oid IS NULL THEN
        RAISE EXCEPTION 'STOP_DEPENDENCY_MISSING: public.public_craftsman_profiles';
    END IF;

    IF pg_catalog.to_regrole('anon') IS NULL
       OR pg_catalog.to_regrole('authenticated') IS NULL
       OR pg_catalog.to_regrole('service_role') IS NULL THEN
        RAISE EXCEPTION 'STOP_EXPECTED_API_ROLE_MISSING: anon/authenticated/service_role must all exist';
    END IF;

    SELECT pg_catalog.string_agg(unexpected.grantee_name, ', ' ORDER BY unexpected.grantee_name)
    INTO v_unexpected_grantees
    FROM (
        SELECT DISTINCT COALESCE(
            grantee.rolname,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE 'OID:' || acl.grantee::text END
        ) AS grantee_name
        FROM pg_catalog.pg_class c
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
        ) acl
        LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = acl.grantee
        WHERE c.oid = v_view_oid
          AND acl.grantee <> c.relowner
          AND (
              acl.grantee = 0
              OR grantee.oid IS NULL
              OR grantee.rolname NOT IN ('anon', 'authenticated', 'service_role')
          )
    ) unexpected;

    IF v_unexpected_grantees IS NOT NULL THEN
        RAISE EXCEPTION 'STOP_UNEXPECTED_PRE_HARDENING_TABLE_GRANTEE: %', v_unexpected_grantees;
    END IF;

    SELECT pg_catalog.string_agg(unexpected.entry, ', ' ORDER BY unexpected.entry)
    INTO v_unexpected_column_grantees
    FROM (
        SELECT DISTINCT pg_catalog.format(
            'column=%I grantee=%s',
            a.attname,
            COALESCE(grantee.rolname, CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE 'OID:' || acl.grantee::text END)
        ) AS entry
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
        CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl
        LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = acl.grantee
        WHERE c.oid = v_view_oid
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND acl.grantee <> c.relowner
          AND (
              acl.grantee = 0
              OR grantee.oid IS NULL
              OR grantee.rolname NOT IN ('anon', 'authenticated', 'service_role')
          )
    ) unexpected;

    IF v_unexpected_column_grantees IS NOT NULL THEN
        RAISE EXCEPTION 'STOP_UNEXPECTED_PRE_HARDENING_COLUMN_GRANTEE: %', v_unexpected_column_grantees;
    END IF;

    RAISE NOTICE 'VIEW_ACL_PRECHANGE_TABLE_GRANTEE_BOUNDARY=PASS';
    RAISE NOTICE 'VIEW_ACL_PRECHANGE_COLUMN_GRANTEE_BOUNDARY=PASS';
END;
$view_acl_preflight$;
CREATE OR REPLACE VIEW public.public_craftsman_profiles
WITH (security_invoker=false, security_barrier=true)
AS
SELECT
    cp.id,
    cp.primary_craft_id,
    cp.is_available,
    p.first_name,
    p.last_name
FROM public.craftsman_profiles cp
JOIN public.profiles p
  ON p.id = cp.id
WHERE cp.kyc_status = 'APPROVED'
  AND p.account_status = 'ACTIVE';
ALTER VIEW public.public_craftsman_profiles OWNER TO postgres;
-- REVIEW DRAFT PATCH: enforce least-privilege ACL on the public discovery view.
-- CREATE OR REPLACE VIEW preserves existing ACLs; reset them explicitly.
REVOKE ALL PRIVILEGES ON TABLE public.public_craftsman_profiles
FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.public_craftsman_profiles
TO anon, authenticated, service_role;
-- REVIEW DRAFT FIX2: confirm the ACL rewrite retained no unreviewed grantee.
DO $view_acl_postcheck$
DECLARE
    v_view_oid oid;
    v_unexpected_grantees text;
    v_remaining_column_acls text;
BEGIN
    v_view_oid := pg_catalog.to_regclass('public.public_craftsman_profiles');
    IF v_view_oid IS NULL THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public.public_craftsman_profiles disappeared after ACL hardening';
    END IF;

    SELECT pg_catalog.string_agg(unexpected.grantee_name, ', ' ORDER BY unexpected.grantee_name)
    INTO v_unexpected_grantees
    FROM (
        SELECT DISTINCT COALESCE(
            grantee.rolname,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE 'OID:' || acl.grantee::text END
        ) AS grantee_name
        FROM pg_catalog.pg_class c
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
        ) acl
        LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = acl.grantee
        WHERE c.oid = v_view_oid
          AND acl.grantee <> c.relowner
          AND (
              acl.grantee = 0
              OR grantee.oid IS NULL
              OR grantee.rolname NOT IN ('anon', 'authenticated', 'service_role')
          )
    ) unexpected;

    IF v_unexpected_grantees IS NOT NULL THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED_UNEXPECTED_POST_HARDENING_TABLE_GRANTEE: %', v_unexpected_grantees;
    END IF;

    SELECT pg_catalog.string_agg(remaining.entry, ', ' ORDER BY remaining.entry)
    INTO v_remaining_column_acls
    FROM (
        SELECT DISTINCT pg_catalog.format(
            'column=%I grantee=%s privilege=%s grantable=%s',
            a.attname,
            COALESCE(grantee.rolname, CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE 'OID:' || acl.grantee::text END),
            acl.privilege_type,
            acl.is_grantable
        ) AS entry
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
        CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl
        LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = acl.grantee
        WHERE c.oid = v_view_oid
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND acl.grantee <> c.relowner
    ) remaining;

    IF v_remaining_column_acls IS NOT NULL THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED_NONOWNER_COLUMN_ACL_REMAINS: %', v_remaining_column_acls;
    END IF;

    RAISE NOTICE 'VIEW_ACL_POSTCHANGE_TABLE_GRANTEE_BOUNDARY=PASS';
    RAISE NOTICE 'VIEW_ACL_POSTCHANGE_NO_NONOWNER_COLUMN_ACL=PASS';
END;
$view_acl_postcheck$;
-- ============================================================================
-- 9. STRUCTURAL SELF-CHECK
-- ============================================================================
DO $verify$
DECLARE
    v_def text;
    v_cfg text[];
    v_secdef boolean;
    v_notification_types text[];
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_enum e
        JOIN pg_catalog.pg_type t ON t.oid=e.enumtypid
        JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace
        WHERE n.nspname='public'
          AND t.typname='account_status'
          AND t.typowner='postgres'::regrole
        GROUP BY t.oid
        HAVING count(*)=2
           AND pg_catalog.array_agg(e.enumlabel::text ORDER BY e.enumsortorder)
               = ARRAY['ACTIVE','SUSPENDED']::text[]
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: account_status enum must contain exactly ACTIVE,SUSPENDED and be postgres-owned';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='profiles'
          AND column_name='account_status'
          AND udt_schema='public'
          AND udt_name='account_status'
          AND is_nullable='NO'
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: profiles.account_status missing or nullable';
    END IF;

    IF pg_catalog.to_regclass('private.admin_account_status_write_contexts') IS NULL
       OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_class c
           WHERE c.oid='private.admin_account_status_write_contexts'::regclass
             AND c.relowner='postgres'::regrole
       )
       OR EXISTS (
           SELECT 1
           FROM (VALUES ('anon'),('authenticated'),('service_role')) AS r(role_name)
           CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER'),('MAINTAIN')) AS p(privilege_name)
           WHERE pg_catalog.has_table_privilege(
               r.role_name::name,
               'private.admin_account_status_write_contexts'::regclass,
               p.privilege_name
           )
       )
       OR EXISTS (
           SELECT 1
           FROM pg_catalog.pg_class acl_obj
           CROSS JOIN LATERAL pg_catalog.aclexplode(
               COALESCE(acl_obj.relacl, pg_catalog.acldefault('r', acl_obj.relowner))
           ) AS acl_entry
           WHERE acl_obj.oid = 'private.admin_account_status_write_contexts'::regclass
             AND acl_entry.grantee = 0
       )
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: account status write context missing, misowned, or exposed to API/PUBLIC privileges';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint c
        WHERE c.conrelid='public.profiles'::regclass
          AND c.conname='profiles_suspension_state_consistency'
          AND c.contype='c'
          AND c.convalidated
          AND position('account_status' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
          AND position('suspended' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
          AND position('active' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
          AND position('suspension_reason' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
          AND position('suspended_at' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
          AND position('suspension_reason is not null' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
          AND position('suspension_reason is null' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
          AND position('suspended_at is not null' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
          AND position('suspended_at is null' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
          AND position('btrim(suspension_reason)' IN pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid,true))) > 0
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: profiles suspension-state consistency constraint missing or invalid';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.profiles'::regclass
          AND tgname='trg_profiles_account_status_write_fence'
          AND tgfoid='private.enforce_account_status_write_fence()'::regprocedure
          AND tgtype=19
          AND NOT tgisinternal
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: account status UPDATE write fence trigger missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.profiles'::regclass
          AND tgname='trg_profiles_account_status_insert_fence'
          AND tgfoid='private.enforce_account_status_insert_fence()'::regprocedure
          AND tgtype=7
          AND NOT tgisinternal
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: account status INSERT write fence trigger missing';
    END IF;

    SELECT pg_catalog.pg_get_functiondef(p.oid), p.proconfig, p.prosecdef
    INTO v_def, v_cfg, v_secdef
    FROM pg_catalog.pg_proc p
    WHERE p.oid='public.admin_set_account_status(uuid,text,text,text)'::regprocedure;

    IF v_def IS NULL OR v_secdef IS NOT TRUE
       OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_proc p
           WHERE p.oid='public.admin_set_account_status(uuid,text,text,text)'::regprocedure
             AND p.proowner='postgres'::regrole
       ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: admin_set_account_status must be postgres-owned SECURITY DEFINER';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(v_cfg) x(config) WHERE x.config='search_path=""') THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: admin_set_account_status must pin empty search_path';
    END IF;

    IF NOT has_function_privilege('authenticated','public.admin_set_account_status(uuid,text,text,text)','EXECUTE')
       OR has_function_privilege('anon','public.admin_set_account_status(uuid,text,text,text)','EXECUTE')
       OR has_function_privilege('service_role','public.admin_set_account_status(uuid,text,text,text)','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'public.admin_set_account_status(uuid,text,text,text)'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: admin_set_account_status privilege boundary is wrong';
    END IF;

    IF position('ACCOUNT_SUSPENDED' IN v_def)=0
       OR position('ACCOUNT_REACTIVATED' IN v_def)=0
       OR position('private.auth_is_admin()' IN v_def)=0
       OR position('INVALID_REASON' IN v_def)=0
       OR position('FORBIDDEN_SELF_ACTION' IN v_def)=0
       OR position('private.enqueue_notification' IN v_def)=0
       OR position('public.audit_logs' IN v_def)=0
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: account status RPC notification/audit path incomplete';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        WHERE p.oid IN (
            'private.enforce_account_status_write_fence()'::regprocedure,
            'private.enforce_account_status_insert_fence()'::regprocedure,
            'private.enforce_active_customer_job_insert()'::regprocedure
        )
          AND (
              p.proowner IS DISTINCT FROM 'postgres'::regrole
              OR p.prosecdef IS DISTINCT FROM TRUE
              OR NOT ('search_path=""'=ANY(COALESCE(p.proconfig,ARRAY[]::text[])))
              OR has_function_privilege('anon',p.oid,'EXECUTE')
              OR has_function_privilege('authenticated',p.oid,'EXECUTE')
              OR has_function_privilege('service_role',p.oid,'EXECUTE')
              OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl_entry WHERE acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
          )
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: internal account-state fences must be postgres-owned SECURITY DEFINER with empty search_path and no API EXECUTE';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.regexp_replace(pg_catalog.pg_get_functiondef(p.oid),'[[:space:]]+',' ','g')
    )
    INTO v_def
    FROM pg_catalog.pg_proc p
    WHERE p.oid='public.publish_job_with_reservation(uuid,text)'::regprocedure;
    IF position('and p.account_status = ''active'' for update' IN v_def)=0
       OR position('account_suspended' IN v_def)=0
       OR position('publish_job_attempt_failed' IN v_def)=0
       OR position('idempotency replay check' IN v_def)
          > position('and p.account_status = ''active'' for update' IN v_def) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: Publish path must lock the ACTIVE customer row after replay handling and preserve its failure envelope';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.regexp_replace(pg_catalog.pg_get_functiondef(p.oid),'[[:space:]]+',' ','g')
    )
    INTO v_def
    FROM pg_catalog.pg_proc p
    WHERE p.oid='private.get_broadcast_eligible_craftsmen(uuid[],uuid,boolean,boolean)'::regprocedure;
    IF position('customer_profile.account_status = ''active''' IN v_def)=0
       OR position('pr.account_status = ''active''' IN v_def)=0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: broadcast eligibility must filter both active customers and active craftsmen';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.regexp_replace(pg_catalog.pg_get_functiondef(p.oid),'[[:space:]]+',' ','g')
    )
    INTO v_def
    FROM pg_catalog.pg_proc p
    WHERE p.oid='private.accept_job_match_core(uuid,text)'::regprocedure;
    IF position('where p.id = v_caller_id and p.role = ''craftsman'' for update' IN v_def)=0
       OR position('where p.id = v_job_customer_id and p.role = ''customer'' for update' IN v_def)=0
       OR position('account_suspended' IN v_def)=0
       OR position('match_attempt_failed' IN v_def)=0
       OR position('idempotency replay check' IN v_def)
          > position('where p.id = v_caller_id and p.role = ''craftsman'' for update' IN v_def)
       OR position('where p.id = v_caller_id and p.role = ''craftsman'' for update' IN v_def)
          > position('where p.id = v_job_customer_id and p.role = ''customer'' for update' IN v_def) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: Accept must lock the provider and customer status rows in the expected order after replay handling';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.regexp_replace(pg_catalog.pg_get_functiondef(p.oid),'[[:space:]]+',' ','g')
    )
    INTO v_def
    FROM pg_catalog.pg_proc p
    WHERE p.oid='public.send_match_chat_message(uuid,text)'::regprocedure;
    IF position('where p.id = v_caller_id and p.account_status = ''active'' for update' IN v_def)=0
       OR position('account_suspended' IN v_def)=0
       OR position('where p.id = v_caller_id and p.account_status = ''active'' for update' IN v_def)
          > position('insert into public.match_chat_messages' IN v_def) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: Chat send must lock/check the ACTIVE sender row before inserting a message';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint
        WHERE conrelid='public.notifications'::regclass
          AND conname='notifications_type_known'
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: notifications_type_known constraint is missing';
    END IF;

    SELECT COALESCE(
        pg_catalog.array_agg(m[1] ORDER BY m[1]),
        ARRAY[]::text[]
    ) INTO v_notification_types
    FROM pg_catalog.pg_constraint c
    CROSS JOIN LATERAL pg_catalog.regexp_matches(
        pg_catalog.pg_get_constraintdef(c.oid,true),
        '''([^'']+)''::text',
        'g'
    ) AS m
    WHERE c.conrelid='public.notifications'::regclass
      AND c.conname='notifications_type_known'
      AND c.convalidated;

    IF v_notification_types IS DISTINCT FROM ARRAY[
        'ACCOUNT_REACTIVATED',
        'ACCOUNT_SUSPENDED',
        'CORRECTION_REQUIRED',
        'JOB_AVAILABLE',
        'JOB_EXPIRED',
        'KYC_APPROVED',
        'KYC_REJECTED',
        'KYC_RESUBMITTED',
        'KYC_SUBMITTED',
        'KYC_SUSPENDED',
        'MATCH_CREATED'
    ]::text[] THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: notification type constraint differs from the exact expected set: %', v_notification_types;
    END IF;

    IF private.critical_push_notification_types() IS DISTINCT FROM ARRAY[
        'MATCH_CREATED',
        'JOB_EXPIRED',
        'JOB_AVAILABLE',
        'KYC_SUBMITTED',
        'KYC_REJECTED',
        'KYC_APPROVED',
        'KYC_SUSPENDED',
        'CORRECTION_REQUIRED',
        'ACCOUNT_SUSPENDED',
        'ACCOUNT_REACTIVATED'
    ]::text[]
       OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_proc p
           WHERE p.oid='private.critical_push_notification_types()'::regprocedure
             AND p.proowner='postgres'::regrole
             AND p.prosecdef IS FALSE
             AND 'search_path=""'=ANY(COALESCE(p.proconfig,ARRAY[]::text[]))
       )
       OR has_function_privilege('anon','private.critical_push_notification_types()','EXECUTE')
       OR has_function_privilege('authenticated','private.critical_push_notification_types()','EXECUTE')
       OR has_function_privilege('service_role','private.critical_push_notification_types()','EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.proacl, pg_catalog.acldefault('f', acl_obj.proowner))) acl_entry WHERE acl_obj.oid = 'private.critical_push_notification_types()'::regprocedure AND acl_entry.grantee = 0 AND acl_entry.privilege_type = 'EXECUTE')
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: critical push allowlist value, owner, execution mode, search_path, or ACL drifted';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.btrim(
            pg_catalog.regexp_replace(
                pg_catalog.regexp_replace(
                    pg_catalog.pg_get_viewdef('public.public_craftsman_profiles'::regclass,true),
                    '[[:space:]]+', ' ', 'g'
                ),
                '\m(public|private)\.', '', 'g'
            )
        )
    ) INTO v_def;
    v_def := pg_catalog.regexp_replace(v_def, '[()]', '', 'g');
    IF pg_catalog.right(v_def,1)=';' THEN
        v_def := pg_catalog.left(v_def,pg_catalog.length(v_def)-1);
    END IF;
    IF v_def IS DISTINCT FROM
       $provider_view_expected$select cp.id, cp.primary_craft_id, cp.is_available, p.first_name, p.last_name from craftsman_profiles cp join profiles p on p.id = cp.id where cp.kyc_status = 'approved'::kyc_status and p.account_status = 'active'::account_status$provider_view_expected$
       OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_class c
           WHERE c.oid='public.public_craftsman_profiles'::regclass
             AND c.relowner='postgres'::regrole
             AND c.relkind='v'
             AND c.relrowsecurity IS FALSE
             AND c.reloptions @> ARRAY['security_invoker=false','security_barrier=true']::text[]
       )
       OR NOT has_table_privilege('anon','public.public_craftsman_profiles','SELECT')
       OR NOT has_table_privilege('authenticated','public.public_craftsman_profiles','SELECT')
       OR NOT has_table_privilege('service_role','public.public_craftsman_profiles','SELECT')
       OR EXISTS (
           SELECT 1
           FROM pg_catalog.pg_class acl_obj
           CROSS JOIN LATERAL pg_catalog.aclexplode(
               COALESCE(acl_obj.relacl, pg_catalog.acldefault('r', acl_obj.relowner))
           ) acl_entry
           WHERE acl_obj.oid = 'public.public_craftsman_profiles'::regclass
             AND acl_entry.grantee = 0
       )
       OR EXISTS (
           SELECT 1
           FROM pg_catalog.pg_class acl_obj
           CROSS JOIN LATERAL pg_catalog.aclexplode(
               COALESCE(acl_obj.relacl, pg_catalog.acldefault('r', acl_obj.relowner))
           ) acl_entry
           LEFT JOIN pg_catalog.pg_roles grantee ON grantee.oid = acl_entry.grantee
           WHERE acl_obj.oid = 'public.public_craftsman_profiles'::regclass
             AND acl_entry.grantee <> acl_obj.relowner
             AND (
                 acl_entry.grantee = 0
                 OR grantee.oid IS NULL
                 OR grantee.rolname NOT IN ('anon', 'authenticated', 'service_role')
             )
       )
       OR EXISTS (
           SELECT 1
           FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role_name)
           CROSS JOIN (VALUES
               ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'),
               ('REFERENCES'), ('TRIGGER'), ('MAINTAIN')
           ) AS p(privilege_name)
           WHERE pg_catalog.has_table_privilege(
               r.role_name::name,
               'public.public_craftsman_profiles'::regclass,
               p.privilege_name
           )
       )
       OR EXISTS (
           SELECT 1
           FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role_name)
           CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('REFERENCES')) AS p(privilege_name)
           WHERE pg_catalog.has_any_column_privilege(
               r.role_name::name,
               'public.public_craftsman_profiles'::regclass,
               p.privilege_name
           )
       )
       OR EXISTS (
           SELECT 1
           FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role_name)
           WHERE pg_catalog.has_table_privilege(
               r.role_name::name,
               'public.public_craftsman_profiles'::regclass,
               'SELECT WITH GRANT OPTION'
           )
       )
       OR EXISTS (
           SELECT 1
           FROM pg_catalog.pg_class acl_obj
           JOIN pg_catalog.pg_attribute column_obj ON column_obj.attrelid = acl_obj.oid
           CROSS JOIN LATERAL pg_catalog.aclexplode(column_obj.attacl) column_acl
           WHERE acl_obj.oid = 'public.public_craftsman_profiles'::regclass
             AND column_obj.attnum > 0
             AND NOT column_obj.attisdropped
             AND column_acl.grantee <> acl_obj.relowner
       )
       OR EXISTS (
           SELECT 1
           FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role_name)
           WHERE NOT EXISTS (
               SELECT 1
               FROM pg_catalog.pg_class acl_obj
               CROSS JOIN LATERAL pg_catalog.aclexplode(
                   COALESCE(acl_obj.relacl, pg_catalog.acldefault('r', acl_obj.relowner))
               ) acl_entry
               WHERE acl_obj.oid = 'public.public_craftsman_profiles'::regclass
                 AND acl_entry.grantee = pg_catalog.to_regrole(r.role_name)::oid
                 AND acl_entry.privilege_type = 'SELECT'
                 AND NOT acl_entry.is_grantable
           )
       )
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public_craftsman_profiles definition, owner/security options, SELECT-only relation ACL, no non-owner column ACL, or non-grantable read boundary drifted: %', v_def;
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.btrim(
            pg_catalog.regexp_replace(
                pg_catalog.regexp_replace(
                    pg_catalog.pg_get_viewdef('public.broadcast_jobs'::regclass, true),
                    '[[:space:]]+', ' ', 'g'
                ),
                '\m(public|private)\.', '', 'g'
            )
        )
    ) INTO v_def;
    IF pg_catalog.right(v_def, 1) = ';' THEN
        v_def := pg_catalog.left(v_def, pg_catalog.length(v_def) - 1);
    END IF;
    IF v_def IS DISTINCT FROM
       $broadcast_view_expected$select job_id as id, craft_id, region_id, description, budget_text, published_at, expires_at, distance_bucket_meters from get_broadcast_job_cards() c(job_id, craft_id, region_id, description, budget_text, published_at, expires_at, distance_bucket_meters)$broadcast_view_expected$
       OR NOT has_table_privilege('authenticated','public.broadcast_jobs','SELECT')
       OR NOT has_table_privilege('service_role','public.broadcast_jobs','SELECT')
       OR has_table_privilege('anon','public.broadcast_jobs','SELECT')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_class acl_obj CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(acl_obj.relacl, pg_catalog.acldefault('r', acl_obj.relowner))) acl_entry WHERE acl_obj.oid = 'public.broadcast_jobs'::regclass AND acl_entry.grantee = 0)
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public.broadcast_jobs no longer preserves the pinned live discovery surface';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid='public.matches'::regclass AND c.relrowsecurity IS TRUE)
       OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid='public.match_chat_messages'::regclass AND c.relrowsecurity IS TRUE)
       OR has_table_privilege('authenticated','public.matches','INSERT')
       OR has_table_privilege('authenticated','public.match_chat_messages','INSERT')
       OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy pol
          WHERE pol.polrelid IN ('public.matches'::regclass,'public.match_chat_messages'::regclass)
            AND pol.polcmd IN ('a','w','d','*')
            AND (pol.polroles @> ARRAY['authenticated'::regrole::oid]
                 OR pol.polroles @> ARRAY[0::oid])
       )
    THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: direct client writes to Match/Chat tables are no longer blocked';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.regexp_replace(pg_catalog.pg_get_functiondef(p.oid),'[[:space:]]+',' ','g')
    )
    INTO v_def
    FROM pg_catalog.pg_proc p
    WHERE p.oid='private.enforce_account_status_write_fence()'::regprocedure;
    IF position('admin_account_status_write_contexts' IN v_def)=0
       OR position('account_status_controlled' IN v_def)=0
       OR position('new.account_status is not distinct from old.account_status' IN v_def)=0
       OR position('new.suspension_reason is not distinct from old.suspension_reason' IN v_def)=0
       OR position('new.suspended_at is not distinct from old.suspended_at' IN v_def)=0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: UPDATE account-status fence semantics are incomplete';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.regexp_replace(pg_catalog.pg_get_functiondef(p.oid),'[[:space:]]+',' ','g')
    )
    INTO v_def
    FROM pg_catalog.pg_proc p
    WHERE p.oid='private.enforce_account_status_insert_fence()'::regprocedure;
    IF position('account_status_insert_controlled' IN v_def)=0
       OR position('new.account_status is distinct from ''active''' IN v_def)=0
       OR position('new.suspension_reason is not null' IN v_def)=0
       OR position('new.suspended_at is not null' IN v_def)=0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: INSERT account-status fence semantics are incomplete';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.jobs'::regclass
          AND tgname='trg_jobs_active_customer_insert_fence'
          AND tgfoid='private.enforce_active_customer_job_insert()'::regprocedure
          AND tgtype=7
          AND NOT tgisinternal
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: direct jobs INSERT account-status fence trigger is missing or rebound';
    END IF;

    SELECT pg_catalog.lower(
        pg_catalog.regexp_replace(pg_catalog.pg_get_functiondef(p.oid),'[[:space:]]+',' ','g')
    )
    INTO v_def
    FROM pg_catalog.pg_proc p
    WHERE p.oid='private.enforce_active_customer_job_insert()'::regprocedure;
    IF position('if auth.uid() is null then' IN v_def)=0
       OR position('where p.id = new.customer_id and p.role = ''customer'' for update' IN v_def)=0
       OR position('if v_status is distinct from ''active''' IN v_def)=0
       OR position('account_suspended' IN v_def)=0 THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: direct jobs INSERT must lock/check the ACTIVE customer before row creation';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid='public.accept_job_match(uuid,text)'::regprocedure
          AND md5(pg_catalog.replace(
            pg_catalog.replace(p.prosrc, pg_catalog.chr(13) || pg_catalog.chr(10), pg_catalog.chr(10)),
            pg_catalog.chr(13), pg_catalog.chr(10)
        ))='21a02de76e0e88ba6d8bf62edb401775'
          AND pg_catalog.length(pg_catalog.replace(
            pg_catalog.replace(p.prosrc, pg_catalog.chr(13) || pg_catalog.chr(10), pg_catalog.chr(10)),
            pg_catalog.chr(13), pg_catalog.chr(10)
        ))=1671
          AND p.prosecdef IS TRUE
          AND 'search_path=""'=ANY(COALESCE(p.proconfig,ARRAY[]::text[]))
          AND pg_catalog.strpos(p.prosrc,'private.accept_job_match_core')>0
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: public Accept RPC no longer delegates through the protected canonical core';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid='private.auth_can_discover_job(uuid)'::regprocedure
          AND md5(p.prosrc)='a1a5a0f50c00bc0a157299c7d72dbcb8'
          AND pg_catalog.length(p.prosrc)=375
          AND pg_catalog.strpos(p.prosrc,'private.get_broadcast_eligible_craftsmen')>0
    ) OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid='private.published_job_has_eligible_craftsperson(uuid)'::regprocedure
          AND md5(p.prosrc)='9af6c557fdba507fd1ff115fa1c3aeb8'
          AND pg_catalog.length(p.prosrc)=295
          AND pg_catalog.strpos(p.prosrc,'private.get_broadcast_eligible_craftsmen')>0
    ) THEN
        RAISE EXCEPTION 'SELF_CHECK_FAILED: existing eligibility consumers drifted from the account-status-filtered canonical function';
    END IF;

    RAISE NOTICE 'ACCOUNT CONTROL PLANE V1.3.6 CURRENT-BASELINE STRUCTURAL SELF-CHECK PASSED';
END;
$verify$;
COMMIT;
-- ============================================================================
-- V1.3.6 CURRENT-BASELINE REBUILD NOTES
--   * Artifact is a current-baseline rebuild over the live-observed post-Bridge
--     baseline and is now stored under a CLI-generated versioned migration path.
--     It remains an unapproved review candidate and has not been applied.
--   * Preserves KYC_RESUBMITTED while extending only ACCOUNT_SUSPENDED and ACCOUNT_REACTIVATED.
--   * Suspension notification dedupe key includes microseconds.
--   * Notification constraint existence is explicitly required by self-check.
--   * Current application function source pins and notification/view dependencies are refreshed from the live read-only catalog; drift fails closed.
--   * Three inherited function pins normalize CRLF/LF before hashing so equivalent source bodies remain verifiable across Windows/Linux dumps; SECDEF/search_path and full normalized source hashes remain pinned.
--   * Structural postconditions pin exact enum/notification sets, constraints, trigger attachments, internal fence owner/SECURITY DEFINER/search_path/ACL, and provider-view definition/options/read grants. Review Draft FIX2 rejects unexpected direct table/column grantees before and after ACL hardening and requires no non-owner column ACL after hardening.
--   * This migration candidate is paired for artifact identity with Runtime Test v1.3.6 and independent read-only Post-Verify v1.3.6; all three SQL artifacts pin the same candidate SHA-256 in their headers or bundle manifest.
--   * Current baseline has no safety_incidents/report entity; incident linkage remains an explicit future integration contract. Top-up initiation has no existing function and must be gated when Paymob is implemented.
-- END — VERSIONED REVIEW CANDIDATE / LAB-ONLY VALIDATION TARGET; NOT APPROVED FOR PRODUCTION
-- ============================================================================