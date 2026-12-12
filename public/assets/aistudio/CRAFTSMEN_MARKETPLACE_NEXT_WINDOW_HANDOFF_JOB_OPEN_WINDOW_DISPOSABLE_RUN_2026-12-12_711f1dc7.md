# CURRENT HANDOFF — Job Open-Window candidate / Run #60 stale terminal receipt-pin correction and next integrated attempt (2026-12-12)

## Governing authority
- Sole active Engineering Delivery Core: `CM-EDC v2.9.7 / CYCLE32-R18 — EXECUTION FIDELITY / CLOSED-LOOP VERIFICATION`, Founder-adopted 2026-12-12.
- Exact source: `Pasted text(20261212-031329).txt`; 166,826 bytes / 733 logical lines; SHA-256 `8ae7d0deac43f3e50b573765d846069e5935131139b990f075c6f98222e25751`.
- Model-runtime qualification remains `NOT_RUN`. Blueprint v1.0 and Founder Authority R21 remain separate authorities.
- Canonical Slot 03: `PROJECT_IMPLEMENTATION_MAP_v0_1_81_2026-12-12.md`, content version `0.1.242`, current cursor §229.

## Accepted baseline / candidate status
- R21 Run #50 `48903642561`: terminal SUCCESS; actual current-14 backup restore/recovery; HTTP 13/13; caller matrix 62/62; worker/push 26/26; RPC ACL 15/15; financial-maintenance effects 5/5; scoped pre/post equality; zero residuals; Disposable cleanup.
- Backup SHA-256 `5a830c0c151f1791368ed39a63e249d6df35cb6894e84e0b966cb1098504c7fc`; official ledger 14 entries, max `20261209067000`.
- Job Open-Window candidate remains outside `supabase/migrations`, `NOT_ADOPTED / NOT_APPLIED`. No hosted Makers/Production access or mutation.
- Provisional max cap seed `1440` minutes is engineering input only, not Founder-approved policy.

## Run #57 — exact failure source correction
- Run `48922278290`, job `150464140013`, commit `bba0ea63e2a6e357cb6199f4547d321978222b08`, terminal `FAILURE`.
- Artifact ID `16594056756`, SHA-256 `c8cafbfef0fcd915fb9b16844905462cf444d11ea2413be3f6d6dd44ebca6e24`; unique Disposable cleanup passed; Makers/Production not accessed.
- Correction to the prior handoff: the error was not an earlier baseline restore test. The orchestrator runs the Job Open-Window qualifier after P1-A ACL/HTTP, caller matrix and worker/push suites. `TEST_EXPECTED_AAL1_DENIAL_MISSING` is the explicit assertion in `engineering/r21/candidates/R21_JOB_OPEN_WINDOW_BEHAVIOR_QUALIFICATION.sql`. The candidate was applied to the unique Disposable and its behavior SQL began; it stopped at the AAL1 negative-write case before emitting its 13-case receipt.
- Baseline receipts emitted before the failure: actual-backup restore/recovery, P1-A ACL15, financial-maintenance 5/5, HTTP13, caller62, worker/push26, cleanup. Overall Run #57 remains FAILURE and is not an accepted integrated PASS.
- The exact underlying cause is not yet proven. The behavior SQL changed JSON `request.jwt.claims` to AAL1 but did not synchronize individual `request.jwt.claim.aal`; the failure receipt did not capture actual effective `auth.uid()`, `auth.jwt()->>'aal'` or `private.auth_is_admin()` at the failure point.

## Diagnostic patch underway
- Branch: `r21-run57-aal1-claim-context-diagnostic-20261212`.
- Behavior SQL now sets both individual and JSON AAL claims consistently (AAL2 initial, AAL1 during negative test), and checks that `auth.uid()` is the synthetic Admin, `auth.jwt()->>'aal'` is `aal1`, and `private.auth_is_admin()` is false before attempting the protected update. The original `FORBIDDEN` denial oracle is unchanged; the test is not weakened.
- The first diagnostic behavior SQL blob was `cc3292e4f9aee9cd2e3cd5df3b9bed83830199dc`; it synchronized individual/JSON AAL claims and prechecked effective UID, AAL1 and Admin gate.
- Run #58 `48924722767`, job `150472286916`, head `3d6f7d474df1e74038f92b6445bc4f46eb58b6bf`, terminal FAILURE. Baseline restore/recovery, ACL15, financial effects 5/5, HTTP13, caller62, worker/push26 and cleanup all passed. Candidate behavior reached the AAL1 negative-write assertion and failed before the 13-case receipt.
- Diagnosis: the precheck passed. Existing `platform_settings_admin_all` uses `USING (private.auth_is_admin())`; at AAL1 this can correctly RLS-filter the UPDATE to zero rows without raising an exception. The old oracle accepted only an explicit FORBIDDEN exception and misclassified this valid zero-row denial as a missing denial. Run #58 did not capture row count, so Run #59 is to prove the corrected behavior.
- Corrected behavior SQL now captures ROW_COUNT, accepts only zero affected rows or explicit FORBIDDEN, and verifies the global setting remains unchanged at 20. Negative-write protection is not weakened.
- Current exact source blobs: candidate `cc5b72e85146d528f312e07a949e661ff528ed8b`; behavior SQL `3f34ace8310f91d493ee58e4a74d4566988bed55`; qualification runner `2b2016a10b8dff1ec2ac9572421338b8075dc0a9`; static test `10276e34b540caf66745c0ebb2a1fd4e34c04c33`.
- Static Run #119 `48925358370` terminal SUCCESS on head `b543fa89bfe6910477deb995e318aca01cb4a3f4`; Run #118 `48925336682` also terminal SUCCESS.
- Run #59 `48925413087` terminal FAILURE only because the runner expected four zero counts instead of five in the final cleanup string. The actual query returned `0|0|0|0|0|15|1440|500`; all five fixture counts were zero, settings were restored, and the runner had already accepted the candidate 13-case PASS JSON, fixture counts and exact pre/post fingerprint equality.
- Runner now expects all five zero counts; static regression pins the exact string. Runner blob `6f669a53946bfd6bcd52c3e3cd43d4a453f6a55b`; static test blob `e74ddff09651f60775bea0102bb6dc794b257639`. Static Runs #120 `48925762905` and #121 `48925768155` both terminal SUCCESS.

## Current execution — Run #60

- One-shot request commit `2e09458554abdc7805d20f14ab92c50fddb3a04c` authorized exactly one new unique Disposable attempt using the unchanged current-14 backup and R21/R67 inputs.
- Run #60 `48925818786`, job `150475919460`, branch `r21-run57-aal1-claim-context-diagnostic-20261212`, head `2e09458554abdc7805d20f14ab92c50fddb3a04c`, event `push`.
- All checkout, pinned CLI, R53 schema reconstruction/hash, compile/static, actionlint, PowerShell parse and workflow YAML steps passed. Main execution step `Execute exact current 14-entry restore/recovery plus P1-A and §175 caller qualification` is currently `IN_PROGRESS`; terminal receipt and exact internal Disposable phase are not yet confirmed.

## Exact next action

1. Inspect Run #60 to terminal; retrieve exact job logs and sanitized artifact.
2. Accept candidate Disposable behavior only with the formal 13/13 receipt, AAL1 denial and unchanged setting, exact pre/post fingerprint equality, cleanup string `0|0|0|0|0|15|1440|500`, unchanged 14-entry ledger and Disposable cleanup.
3. If Run #60 fails, diagnose its first exact cause and cleanup before any new run; do not automatically retry.
4. If the candidate receipt passes, complete the separate end-to-end successful publish/expiry snapshot effect. Current 13 cases verify function-definition wiring only.

Candidate remains `NOT_ADOPTED / NOT_APPLIED / NOT IN supabase/migrations`. The provisional 1440-minute cap remains Founder-unapproved. No hosted Makers/Production access, mutation, migration push, merge, deployment or hosted Drop/Create is authorized.

## Boundaries
- No hosted Makers/Production access or mutation; no production migration push, merge or deployment.
- Candidate remains `NOT_ADOPTED / NOT_APPLIED / NOT IN supabase/migrations`.
- Do not weaken the AAL1 denial expectation or treat later PASS markers as overriding Run #57's failure.
- Do not start another full Disposable run before the focused diagnostic and static PASS.


## Run #60 terminal diagnosis — candidate 13/13 PASS; terminal verifier stale hash — 2026-12-12

- Run #60 `48925818786`, job `150475919460`, branch `r21-run57-aal1-claim-context-diagnostic-20261212`, head `2e09458554abdc7805d20f14ab92c50fddb3a04c`, terminal `FAILURE`.
- All integrated baseline gates passed: exact current-14 restore/recovery, R67 failure injection/recovery, P1-A RPC ACL `15/15`, financial-maintenance `5/5`, GoTrue/PostgREST HTTP `13/13`, caller matrix `62/62`, worker/push `26/26`, Disposable cleanup and container stop.
- Candidate receipt exists and reports `R21_JOB_OPEN_WINDOW_DISPOSABLE_BEHAVIOR_PASS`, `case_count=13`, all 13 cases, `exact_rollback=true`, matching pre/post fingerprint `85c2ecd7892bd611f74222e6e85202f7`, post-rollback counts `0|0|0|0|0|15|1440|500`, restored settings `15/1440/500`, unchanged 14-entry ledger/max `20261209067000`, and Disposable-only candidate application.
- The sole terminal failure: workflow verifier expected stale candidate blob `d368715e3a7f17cc40246b7c87d8ad85bd7cd55c`; receipt and qualification runner correctly use `cc5b72e85146d528f312e07a949e661ff528ed8b`. Artifact `16595891890`, SHA-256 `bce0b208861f8530f51245b04d05074e7a041ffb55b94f5b5d7852077681214d`.

## Corrected verifier + static acceptance

- Workflow `.github/workflows/r21-caller-matrix-disposable.yml` now expects candidate blob `cc5b72e85146d528f312e07a949e661ff528ed8b`; workflow blob `08c8fa3eaae151bb0150b194e3321d01fbc6d44c`.
- Added static regression `test_terminal_receipt_verifier_uses_exact_pinned_candidate_blob`; static test blob `eeca97d4a869accb36d43c849033ac810086e487`.
- Static Run #122 `48926394398`, exact head `0718dda39350125a2cb5400d6715b09ff4087387`, terminal `SUCCESS`; all R21 offline/static tests, compile, actionlint and YAML parsing passed.
- One-shot integrated rerun authorization recorded in request commit `780305b9f88179bfee25cc06263b97c1abbf432c`. It created Run #61 `48926458619`, job `150478036888`, branch `r21-run57-aal1-claim-context-diagnostic-20261212`, exact head `780305b9f88179bfee25cc06263b97c1abbf432c`. Run #61 is currently in the integrated current-14 restore/recovery + P1-A/§175 execution step. Follow it to terminal; do not automatically retry after failure.

## Exact next work

1. Check for the one authorized integrated run after request commit `780305b9f88179bfee25cc06263b97c1abbf432c`. Require all baseline gates and final terminal receipt acceptance, including candidate 13/13, unchanged AAL1-protected setting, exact fingerprint equality, zero residuals, unchanged official 14-entry ledger, and Disposable cleanup.
2. After integrated terminal acceptance, add and run a separate Disposable effect-level test: perform a successful job publish using a synthetic authorized actor and assert the persisted `jobs.expires_at` equals the effective category/parent/global duration snapshot. Verify no later setting change retroactively alters the published job expiry. This closes the remaining gap not covered by the current 13th function-definition wiring case.
3. Keep the candidate outside `supabase/migrations`, `NOT_ADOPTED / NOT_APPLIED`. The 1440-minute cap remains Founder-unapproved. No hosted Makers/Production access or mutation, migration push, deployment, merge or hosted Drop/Create.


## Run #61 — current integrated qualification

- Run #61 `48926458619`, job `150478036888`, head `780305b9f88179bfee25cc06263b97c1abbf432c`, created by the single authorized request-file push after Static Run #122 passed.
- All preflight/checkout/static/actionlint/PowerShell/YAML steps are complete successfully. Main integrated step `Execute exact current 14-entry restore/recovery plus P1-A and §175 caller qualification` is `IN_PROGRESS` at last check.
- No terminal outcome is claimed yet. Next: inspect Run #61 to terminal, fetch exact logs and artifact, and confirm the corrected terminal receipt pin accepts candidate blob `cc5b72e85146d528f312e07a949e661ff528ed8b`. Require the baseline gates, candidate 13/13, AAL1 denial with unchanged setting, exact rollback fingerprint, zero residual fixtures, unchanged 14-entry ledger, and Disposable cleanup.


## Run #61 terminal diagnosis + Static Run #123 — 2026-12-12

- Run #61 `48926458619`, job `150478036888`, head `780305b9f88179bfee25cc06263b97c1abbf432c`, terminal `FAILURE`. Integrated execution itself succeeded: current-14 actual-backup restore/recovery; ACL15; financial5/5; HTTP13/13; caller62/62; worker/push26/26; Job Open-Window behavior13/13; exact rollback fingerprint; cleanup and Disposable container stop.
- Formal receipt: candidate blob `cc5b72e85146d528f312e07a949e661ff528ed8b`; behavior SQL blob `3f34ace8310f91d493ee58e4a74d4566988bed55`; case_count13; matching fingerprint `85c2ecd7892bd611f74222e6e85202f7`; counts `0|0|0|0|0|15|1440|500`; official ledger14/max `20261209067000`.
- Sole failure: terminal verifier had stale behavior SQL pin `b167c2b83ba4279577366ad5cc96b8d58212935f`; receipt and runner correctly used `3f34ace8310f91d493ee58e4a74d4566988bed55`. Artifact `16595409291`, SHA-256 `90c0dec8bc0f6d8edf637b715eaf544835adad213e75a69b553e9aa80ad1aa04`. Fallback cleanup/container stop passed.
- Corrected workflow pin; workflow blob `d4f1752e76079db75a245c50fbbaf6ccb05d4d28`, commit `a0d2e9c7f00063f30867c755323d55450a5666b4`. Added static regression; test blob `1c6c65a680e0349de98f4cbb63297d4c5d9831ec`, commit `65dd3f0e946fdb811825455282c77491cd5c91f4`.
- Static Run #123 `48926888819`, exact head `65dd3f0e946fdb811825455282c77491cd5c91f4`, terminal SUCCESS. Compile, all offline/static suites, Job Open-Window `8/8`, actionlint, YAML parsing and no-database/no-secrets boundary passed.

## Next exact work

- Run #61's one-shot authorization is consumed. Do not auto-retry. A fresh explicit one-shot request authorization is required before another integrated Disposable run to validate the now-correct candidate and behavior SQL blob pins.
- Once terminal integrated acceptance passes, run the distinct successful-publish effect test: synthetic authorized publisher; persisted `jobs.expires_at` equals resolved duration snapshot; later configuration changes do not retroactively alter it. Existing 13 cases do not yet prove the persisted publish effect.
- Candidate remains `NOT_ADOPTED / NOT_APPLIED / NOT IN supabase/migrations`; 1440-minute cap remains Founder-unapproved. Hosted Makers/Production remains untouched.


## Run #62 terminal diagnosis + Static Run #124 — 2026-12-12

- Run #62 `48927026609`, job `150479901247`, head `2eb282b86a9243306c704a2b24083827bf138667`, terminal FAILURE only at terminal receipt verifier. Integrated restore/recovery, ACL15, financial5/5, HTTP13, caller62, worker/push26, candidate13/13, exact rollback, Disposable cleanup and container stop passed.
- Receipt: candidate blob `cc5b72e85146d528f312e07a949e661ff528ed8b`; behavior SQL blob `3f34ace8310f91d493ee58e4a74d4566988bed55`; fingerprint `85c2ecd7892bd611f74222e6e85202f7` pre/post; actual counts `0|0|0|0|0|15|1440|500`; ledger14/max `20261209067000`.
- Sole mismatch: workflow expected four zero counts `0|0|0|0|15|1440|500`; receipt correctly reported five `0|0|0|0|0|15|1440|500`. Artifact `16595903326`, SHA-256 `3257357b9982bb9657b2422d0273d1cd69bba5aeedc504f7581ab8d99ebbfaf7`. Cleanup/container stop passed.
- Workflow corrected; blob `5c0055caa50ccb13568508f8230269ba18e648ff`, commit `052df7bca8b18a34f50ac05dd7836961225b09ab`. Static regression added; test blob `c008c9bfc815d1b83034f4c3844b07690942d324`, commit `3c029dc025640fb6f6edba79d15eada59b01a6f8`.
- Static Run #124 `48927327452` terminal SUCCESS; compile, all offline tests, actionlint, YAML parsing and no-database/no-secrets boundary passed.

## Next exact work

- Run #62 one-shot authorization is consumed. A new explicit one-shot request is required before another integrated Disposable run; no automatic retry.
- On integrated terminal acceptance, separately qualify successful publish and persisted `jobs.expires_at` snapshot/non-retroactivity.
- Candidate remains `NOT_ADOPTED / NOT_APPLIED / NOT IN supabase/migrations`; cap 1440 remains Founder-unapproved; hosted Makers/Production untouched.
