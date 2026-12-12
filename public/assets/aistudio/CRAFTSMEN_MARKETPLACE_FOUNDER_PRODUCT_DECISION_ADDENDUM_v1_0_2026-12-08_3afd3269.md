# Craftsmen Marketplace — Founder Product Decision Addendum v1.0
## P1-A Provider Categories, Primary/Secondary Specialty Lifecycle & Job Commercial Snapshot

**Decision date:** 2026-12-08 (Africa/Cairo)  
**Status:** `FOUNDER-ADOPTED / SUPPLEMENTAL TO BLUEPRINT v1.0 / P1-A DESIGN BASELINE / NOT A MIGRATION`  
**Parent authority:** Founder-Adopted Unified Product & Engineering Blueprint v1.0, adopted 2026-12-05.  
**Separate authorities:** CM-EDC v2.8.1 / CYCLE32-R2 remains the sole active Engineering Delivery Core; Founder Authority R21 remains separate and unchanged.  
**Scope:** The exact provider/category, approval and Job fee-snapshot decisions recorded below. All other Blueprint v1.0 clauses remain unchanged.

---

## 1. Founder adoption and relationship to Blueprint v1.0

The Founder expressly approved the decision package presented in this conversation and directed that the decisions be fixed in the project documents. This Addendum records that approval as a later, explicit Founder decision under Blueprint v1.0 Part IV.4.

**The exact adopted Blueprint v1.0 source file is preserved byte-for-byte.** This Addendum supplements it; it does not rewrite, replace, or silently alter the adopted source. Read the two together. Within the narrow scope stated here, this later Addendum controls where it adds specificity or resolves an open choice. Every unrelated Blueprint requirement remains in force.

This is a product/engineering design decision record. It is not proof of implementation, runtime qualification, or live Makers state. It does not authorize a Makers migration, production write, PR merge, deployment, or any R21 Hosted Drop/Create operation.

## 2. Decisions already fixed by Blueprint v1.0 — reaffirmed, not changed

The following are not new product decisions in this Addendum; they remain binding from the original Blueprint:

1. Provider domain identity (`provider_type`) and activity capability (`activity_type`) are separate dimensions. Activity capability is `SERVICES`, `PRODUCTS_AND_GOODS`, or `BOTH`.
2. Each Job has one selected request category and one atomic activity. `BOTH` is a provider/category capability, never a Job activity.
3. Admin manages provider types, category hierarchy and category activity applicability. Eligibility is server-authoritative.
4. The ten initial craft specialties in Blueprint §M remain the starter taxonomy.
5. Customer and provider Match fees are separate. Blueprint §F.7 controls the precedence: selected subcategory override, then main/parent category override, then the applicable activity default, then general default; a `BOTH` category without a category/parent override uses the general default.
6. Both gross fees are fixed at Job Publish. The customer amount is reserved then; the provider amount is charged on valid Accept. Later fee-setting changes affect only future Jobs.
7. First Valid Accept remains the only Match winner. Promotions remain separate from the gross fee basis.

No decision here changes these outcomes.

## 3. Product taxonomy and legacy category preservation

### 3.1 Initial craft-category seed

The ten starter categories listed in Blueprint §M are explicitly classified as `SERVICES` categories for the initial seed:

- Plumbing
- Electrical
- Carpentry
- Painting
- Air Conditioning
- Appliance Repair
- Tiling & Ceramics
- Gypsum & Decorations
- Welding & Blacksmithing
- Aluminum & Glass

Each is to receive an explicit `SERVICES` applicability record when the category/activity seed is implemented. This does not automatically classify its descendants or imply that an unapproved child inherits activity applicability; each category node must have explicit applicability as required by the approved taxonomy.

The initial product/retail category list is **not** expanded by this decision. Examples such as Supermarket, Roastery and Electrical Supplies in the Blueprint remain examples, not an adopted initial seed list.

### 3.2 Quarantine and preserve legacy/fixture-like rows

- The three exact `P1A R4 Synthetic Category A/B/C` records are qualification fixtures, not marketplace taxonomy. Exclude them from product seeds and user-facing category selection.
- `A2 Craft`, `R1B Craft`, and `Appendix Craft` are provenance-uncertain in the retained 02-Dec Disposable evidence. Do not infer their meaning, activity, or final taxonomy role from their labels.
- Preserve their existing IDs, labels and relationships until source provenance and any legacy provider dependencies have been mapped. No automatic rename, deletion, reclassification, or conversion to product taxonomy is allowed by this decision.
- The three legacy provider records pointing at A2/R1B remain unclassified for `provider_type` and `activity_type`. Those values must be mapped individually from reliable provider/source evidence. Never infer them from category names, availability, or approval status.

The evidence above is bounded to the dated 02-Dec Disposable; any future target (including Makers) requires its own inventory before a data migration.

## 4. Provider primary and secondary category model

### 4.1 Primary category

Every provider has **exactly one effective approved primary category** at a time. This applies across provider domain types. The provider's `provider_type`, `activity_type`, and approved category assignments remain independent facts; a `BOTH` capability does not create multiple primary categories.

### 4.2 Secondary categories

A provider may hold zero or more approved secondary category assignments in addition to the one primary category. A secondary assignment:

- must be an explicit taxonomy node with explicit activity applicability;
- must be requested or accepted by the provider;
- requires a separate trusted Admin approval before it expands matching eligibility;
- is represented distinctly from the primary assignment and is not encoded by overloading the legacy primary-change request table;
- must be enforced by server-side eligibility, not merely displayed or filtered by the client.

No subtype-specific numeric maximum is imposed in this initial MVP decision. Avoid inventing a different arbitrary cap for each provider type before the actual production taxonomy and provider needs are established. This does **not** permit self-service unlimited eligibility expansion: every added secondary category is individually subject to Admin approval and audit. A measured/configurable cap may be proposed later if actual taxonomy breadth, abuse, or matching-quality evidence justifies it; it requires a separately recorded decision.

Adding or reactivating a secondary assignment requires Admin approval. A provider-requested removal/withdrawal may be applied through a trusted server operation after compatibility checks; it must be audited and must not silently delete or strand linked service records.

## 5. Primary-category change lifecycle

### 5.1 Request, decision and effective state

Keep `craftsman_specialty_change_requests` as the backward-compatible path for **primary-category changes**. A request is a proposal, not the category change itself. It is created as `PENDING`; the effective primary remains unchanged until an authorized Admin approves it.

The Admin approval operation must atomically:

1. lock/revalidate the request and provider;
2. revalidate the requested category, activity applicability and provider eligibility;
3. apply the new effective primary category;
4. update the normalized category-assignment registry and the legacy `primary_craft_id` consistently;
5. apply only the provider-confirmed previous-primary/secondary choice and the explicit service reconciliation described below;
6. record reviewer, decision time, request result and a durable Audit event; and
7. commit the category effects and terminal request outcome together.

If a critical step fails, the entire operation rolls back. A terminal request status alone must never be treated as proof that the primary-category effect was applied. Notifications are sent only after commit and are retry-safe.

### 5.2 What happens to the previous primary

The previous primary does **not** become secondary automatically.

When submitting a primary-change request, the provider must explicitly state whether they want to retain the previous primary as a secondary category:

- **No:** when the new primary is approved, the old primary stops granting category eligibility.
- **Yes:** the old primary is proposed as a secondary assignment and is retained only if that secondary assignment is also valid and approved. It must not be silently retained merely because it used to be primary.

A request cannot leave both old and new categories effectively primary.

### 5.3 Service reconciliation — no silent deletion or reassignment

Before a primary change can be approved, every existing service offering linked to the provider must be checked against the provider's resulting approved primary/secondary assignments.

- A service that remains compatible may remain active under its explicitly valid category assignment.
- A service that is no longer compatible must be explicitly remapped by the provider to an approved resulting category, or explicitly withdrawn/deactivated by the provider before approval.
- The system must not silently delete a service, silently change its category, or leave an active service outside the provider's approved category assignments.
- Historical service records and Audit history are preserved; withdrawal is not an instruction to erase history.

If the service set has not been reconciled, primary approval cannot commit. The approval transaction applies the new primary, secondary choice, service mapping/withdrawal state, compatibility records, request outcome and Audit atomically.

### 5.4 Rejection and reapplication

- Rejection leaves the effective primary, approved secondary assignments and service mappings unchanged.
- A terminal `APPROVED` or `REJECTED` request is immutable; never reopen or reset it.
- After rejection, the provider may submit a **new request attempt** for the same category. Each attempt has its own durable identity and decision history. Do not overwrite prior reviewer, reason, timestamp or status. Use append-only request history or an equivalent durable per-attempt audit model.

## 6. Admin authorization and reviewer identity

All approval and eligibility-expanding category operations use a trusted server/RPC boundary. The operation must invoke the existing `private.auth_is_admin()` authorization contract, which checks an active `private.admin_accounts` identity bound to `auth.uid()`, JWT AAL2 and a verified MFA factor. `profiles.role` alone is not an Admin authority.

Ordinary clients must not have direct DML authority over protected provider-category assignments, category-activity applicability, fee configuration, approval outcomes or commercial snapshots. The authenticated client may request a decision through the explicitly authorized server/RPC boundary; it does not execute the protected write itself. Do not expose `service_role` credentials to a client.

For new approval/reviewer references, use `auth.users(id)` as the reviewer identity FK. This matches the principal used by `private.auth_is_admin()` and avoids requiring a separate `profiles` row for an Admin. Align the R4 `provider_category_assignments.reviewed_by` FK to this identity contract when implementing the schema change; preserve valid existing UUID identities. This choice is selected but still requires a positive synthetic Admin runtime test in a fresh Disposable, including an authorized Admin with no Profile row and negative AAL1/unverified-MFA/inactive-Admin cases.

The exact current Admin UI/API caller was not found in the connected source. Do not claim one exists. Implement the trusted boundary as a new, explicit application/database contract or trace it from newly supplied authoritative source before integrating it.

## 7. Job commercial snapshot — selected engineering architecture

### 7.1 One authoritative snapshot per published Job

Select one dedicated one-to-one immutable relation, working name `job_commercial_snapshots`, as the authoritative publish-time commercial basis. Do not create competing fee authorities in `jobs`, `customer_reservations`, `matches`, or Audit JSON. Existing reservations and Match rows retain their own operational/settlement values and references, but the Job snapshot is the single source for the original gross fee basis.

The logical snapshot records at least:

- one immutable snapshot identity and unique Job identity;
- resolver/schema version, currency `EGP`, and capture timestamp;
- selected category and atomic Job activity at Publish;
- both gross values: customer and provider;
- independent fee source level for each party (`CATEGORY_OVERRIDE`, `PARENT_OVERRIDE`, `ACTIVITY_DEFAULT`, or `GENERAL_DEFAULT`), source category/configuration identity when applicable, and resolved amount;
- sufficient deterministic provenance to explain why the selected amount won, including the `BOTH` no-category/parent-override general-default rule.

Physical columns, types and constraints are derived from the real schema and resolver inputs before SQL is authored; the working table name is not permission to invent missing column names.

### 7.2 Write/read contract

- **Publish:** resolve customer and provider gross amounts once; insert the unique snapshot; create the customer reservation with `gross_amount = snapshot.customer_gross_fee`; and transition the Job to `OPEN` in one trusted atomic operation. An idempotent replay returns the original snapshot/reservation and never re-resolves current settings.
- **Broadcast and no-eligible checks:** read `snapshot.provider_gross_fee`; do not read current fee configuration to determine the published Job's provider gross fee.
- **Accept and Match:** use the same snapshot provider amount. Confirm the customer reservation gross equals the snapshot customer amount. Store applied gross amounts, promotion coverage/credit references, and snapshot identity/version on the Match/financial trace as required for reconciliation. Concurrent Accepts still produce one Match only.
- **Promotions:** remain a separate credit/coverage layer over the fixed gross amounts. Promotion eligibility/credit use may be revalidated at its designated lifecycle point, but cannot mutate the gross snapshot.
- **Audit/ledger:** financial operations remain the idempotent financial ledger; Audit supports provenance and administrative traceability. Neither becomes a second mutable snapshot authority.
- **Immutability:** snapshot is insert-once and cannot be updated or deleted by ordinary actors. It is created only by trusted Publish logic.

### 7.3 Historical cutover

The retained 02-Dec Disposable had zero OPEN Jobs and zero ACTIVE reservations; this is not evidence of the current Makers cutover population. Every future target must independently count OPEN Jobs and active reservations.

Never fabricate a historical provider fee by reading today's mutable setting. If a target OPEN Job lacks a provable provider gross amount at Publish, preserve the evidence, stop that affected cutover path, and obtain a specific Founder disposition. Do not invent or backfill an amount while representing it as the original published fee.

## 8. Implementation and qualification gates

These are required before this contract is considered implemented:

1. Seed the ten Blueprint §M starter craft categories as explicit `SERVICES`; keep fixture and uncertain legacy categories out of that seed.
2. Verify one-effective-primary uniqueness and explicit approved-secondary eligibility across all provider types; verify no implicit category applicability inheritance.
3. Verify secondary additions cannot expand eligibility before Admin approval; verify provider withdrawal takes effect only after trusted compatibility checks and is audited.
4. Test primary-change request creation, provider-confirmed old-primary retention choice, service remapping/withdrawal requirements, Admin approval atomicity and rollback; prove a rejected request leaves all effective assignments/services unchanged.
5. Test a new reapplication attempt after rejection while retaining the prior terminal request and all review evidence.
6. Test Admin AAL2 + verified MFA + active admin-account authorization, unauthorized/non-Admin/AAL1/unverified-MFA/inactive-account rejection, and reviewer FK operation for a real synthetic Admin `auth.users` identity without a Profile row.
7. Test fee resolution in both parties independently: subcategory, direct main/parent, activity default, general fallback, explicit zero override, BOTH with no category/parent override, and fail-closed missing configuration.
8. Prove setting changes after Publish do not affect snapshot, reservation, broadcast, no-eligible, Accept, Match or replay; prove all idempotent paths retain the original snapshot and only one Match/charge can occur.
9. Prove target OPEN-Job/ACTIVE-reservation inventory and historical-fee reconstruction before any snapshot cutover; never backfill from current settings.
10. Verify RLS/grants/RPC execution privileges so no ordinary client can write protected assignments, approvals, applicability, fee settings or snapshots.

## 9. Explicitly unresolved data facts — not product decisions

The following are intentionally not guessed or silently resolved by this Addendum:

- exact `provider_type` and `activity_type` for each of the three legacy providers currently pointing at A2/R1B;
- provenance and ultimate disposition of A2 Craft, R1B Craft and Appendix Craft;
- the correct taxonomy mapping for any actual provider/service record until its source and relationship are verified;
- current Makers category/provider/service/OPEN-Job state, which must be independently inventoried at the time of any future target work;
- positive Admin runtime evidence and the exact external application caller, because the retained Disposable has no Admin accounts and the current connected repositories do not expose the Admin/Flutter caller.

These are evidence/mapping tasks, not invitations to reopen the adopted product decisions. Do not modify a legacy provider or category until its individual mapping is grounded in reliable source evidence.

## 10. Effect and non-authorization

This Addendum and the associated P1-A contract are Founder-adopted design decisions. They do not constitute a migration, SQL execution, production authorization, PR approval/merge, deployment, or authorization to modify Makers. The next implementation artifact must be derived from the exact verified schema/repository contracts and qualified on a fresh local Disposable. Keep the successful R4 Disposable unchanged as evidence. Founder Authority R21 and its `BLOCKED_PENDING_GATES` Hosted Drop/Create state remain untouched.

**End of Founder Product Decision Addendum v1.0.**
