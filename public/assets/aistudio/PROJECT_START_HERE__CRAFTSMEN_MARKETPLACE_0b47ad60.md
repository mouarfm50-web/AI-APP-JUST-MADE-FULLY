# PROJECT START HERE — CRAFTSMEN MARKETPLACE

**Status:** `CURRENT NAVIGATION POINTER — NOT SLOT 03 PROJECT STATE`
**Last refreshed:** `2026-12-12 (Africa/Cairo)`

## Active authority

- **Sole active Engineering Delivery Core:** `CM-EDC v2.9.7 / CYCLE32-R18 — EXECUTION FIDELITY / CLOSED-LOOP VERIFICATION`.
- **Founder adoption:** 2026-12-12; exact source `Pasted text(20261212-031329).txt`; 166,826 bytes / 733 logical lines; SHA-256 `8ae7d0deac43f3e50b573765d846069e5935131139b990f075c6f98222e25751`.
- **Model-runtime qualification:** `NOT_RUN`.
- Blueprint v1.0 remains the independent Product/Engineering authority. Founder Authority R21 remains separate and scope-specific.

## Canonical project state — Slot 03

`/Craftsmen Marketplace/CONTINUITY_v0_1_80_2026-12-12/PROJECT_IMPLEMENTATION_MAP_v0_1_81_2026-12-12.md`

- Content version: `0.1.244`.
- Current cursor: `§231 — Run #62 candidate 13/13 and integrated baseline gates PASS; terminal verifier rejected stale four-zero cleanup field; corrected five-zero pin + static regression; Static Run #124 PASS`.
- The Implementation Map is the sole living project-state/cursor record. This file and handoffs are navigation/evidence pointers only.

## Accepted R21 baseline

- Run #50 `48903642561`: terminal `SUCCESS`.
- Exact current-14 backup SHA-256: `5a830c0c151f1791368ed39a63e249d6df35cb6894e84e0b966cb1098504c7fc`; official ledger 14 entries, max `20261209067000`.
- PASS: actual-backup restore/recovery; HTTP 13/13; caller matrix 62/62; worker/push 26/26; RPC ACL 15/15; financial-maintenance effects 5/5; scoped pre/post equality; zero residuals; Disposable cleanup.

## Current engineering work — Job Open-Window + Broadcast Configuration

- Candidate repo: `mouarfm50-web/craftsmen-marketplace`.
- Candidate branch: `job-open-window-category-override-20261212`.
- Candidate SQL: `.migration-candidate/20261212010000_job_open_window_category_override_v1.sql`.
- Candidate remains `NOT_ADOPTED / NOT_APPLIED / NOT IN supabase/migrations`.
- Product design: 15-minute global default; child → parent → global category override; publish-time `jobs.expires_at` snapshot; Admin-controlled maximum cap; broadcast fanout seed 500 if missing.
- The `1440`-minute maximum remains provisional engineering input, not Founder-approved product policy.

### Run #57 correction

- Run #57 `48922278290`, job `150464140013`, terminal `FAILURE`; artifact `16594056756`, SHA-256 `c8cafbfef0fcd915fb9b16844905462cf444d11ea2413be3f6d6dd44ebca6e24`; unique Disposable cleanup PASS; Makers/Production not accessed.
- Exact failure `TEST_EXPECTED_AAL1_DENIAL_MISSING` was raised by the candidate Job Open-Window behavior SQL, not an earlier restore-baseline test. The candidate was applied to the unique Disposable and its 13-case test began, then stopped at the AAL1 negative-write assertion. No 13/13 receipt or rollback-fingerprint acceptance exists.
- Existing baseline suites emitted PASS markers before the candidate assertion: ACL15, financial effects 5/5, HTTP13, caller62, worker/push26, restore/recovery and cleanup. Overall Run #57 remains FAILURE.

### Diagnostic branch and current next action

- Branch: `r21-run57-aal1-claim-context-diagnostic-20261212`.
- Behavior SQL now synchronizes individual and JSON AAL claims and explicitly checks effective UID, JWT AAL1 and `private.auth_is_admin()=false` before the unchanged denial oracle.
- Run #58 `48924722767` is terminal FAILURE at `TEST_EXPECTED_AAL1_DENIAL_MISSING`. The precheck passed. The baseline `platform_settings_admin_all` RLS policy can deny an AAL1 UPDATE by filtering it to zero affected rows; the prior test incorrectly required a FORBIDDEN exception.
- Corrected behavior SQL blob `3f34ace8310f91d493ee58e4a74d4566988bed55` now accepts only zero affected rows or explicit FORBIDDEN and verifies the setting remains unchanged. Runner blob `2b2016a10b8dff1ec2ac9572421338b8075dc0a9`; static test blob `10276e34b540caf66745c0ebb2a1fd4e34c04c33`.
- Run #59 `48925413087` terminal FAILURE only at a cleanup verifier expected-string mismatch. Candidate PASS JSON (13 cases), fixture assertions and exact pre/post fingerprint equality had already passed. Actual cleanup query: `0|0|0|0|0|15|1440|500`; runner expected only four zero counts. All five fixture counts were zero; settings were 15/1440/500; Disposable cleanup passed.
- Runner corrected to expect all five zeros; static regression pins the exact value. Static Run #121 `48925768155` terminal SUCCESS.
- Run #60 `48925818786` is terminal FAILURE only at the integrated terminal receipt verifier. The candidate receipt itself is present and reports 13/13 PASS, exact rollback, matching fingerprint `85c2ecd7892bd611f74222e6e85202f7`, zero residuals `0|0|0|0|0|15|1440|500`, unchanged 14-entry ledger, and Disposable cleanup PASS.
- Root cause: workflow terminal verifier expected stale candidate blob `d368715e3a7f17cc40246b7c87d8ad85bd7cd55c`; receipt and runner correctly use `cc5b72e85146d528f312e07a949e661ff528ed8b`. Corrected the workflow pin and added a static regression. Static Run #122 `48926394398` terminal SUCCESS. Run #62 `48927026609` is terminal FAILURE only at the terminal receipt verifier: it expected four zero fixture counts while the actual receipt correctly reports five. All integrated execution gates, candidate 13/13, exact rollback and cleanup passed; Disposable container stopped. Artifact `16595903326`, SHA-256 `3257357b9982bb9657b2422d0273d1cd69bba5aeedc504f7581ab8d99ebbfaf7`.
- **Next:** inspect Static Run #122 to terminal SUCCESS. Then perform exactly one fresh integrated Disposable run to obtain terminal acceptance. After that, separately test an actual successful publish and observe `jobs.expires_at`; the 13-case suite verifies function-definition wiring only.

## Boundaries

- No hosted Makers/Production access or mutation; no production migration push, merge or deployment.
- Do not weaken the AAL1 denial expectation or treat later PASS markers as overriding Run #57's failure.
- Flutter/frontend remains a later product stage; this work is backend/Database qualification.

## Continuity files

- Current handoff: `CRAFTSMEN_MARKETPLACE_NEXT_WINDOW_HANDOFF_JOB_OPEN_WINDOW_DISPOSABLE_RUN_2026-12-12.md`.
- Active Core reference: `ACTIVE_GOVERNING_CORE_REFERENCE_CURRENT.md`.
- Canonical project state: `PROJECT_IMPLEMENTATION_MAP_v0_1_81_2026-12-12.md`.
