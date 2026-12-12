# P0 — Applied Migration Statement Recovery Receipt

**Date:** 2026-12-03 (Africa/Cairo)  
**Disposition:** `LEDGER_STATEMENT_RECOVERY_PASS / CANDIDATE_FILES_ONLY / CANONICAL_BLANK_TO_CURRENT_NOT_PROVEN`

## What was recovered

A verified database dump already present in the project Library was read locally. Only the `COPY supabase_migrations.schema_migrations` block was parsed. The script decoded PostgreSQL COPY escaping and the one-dimensional `text[]` representation in the migration `statements` column. It did not export or package application table rows, Auth users, push-device records, secrets, cron history or other database data.

- Dump: `dump-postgres-202612022301.sql`
- Capture timestamp in its header: `2026-12-02 23:01:26`
- PostgreSQL: `17.6`; pg_dump: `17.0`
- Dump bytes: `78,730,496`
- Dump SHA-256: `1bf5eb4333b54fd273b588fc2b25761bb5bbb58c12c296e23c169ea4bdfea1d4`
- The matching Library receipt states eight application migration versions through `20261202204609`. One additional UUID-keyed internal/system row is not counted as an application migration.
- The dump contains an embedded `push-worker` cron target referring to the Makers project reference. This strengthens the association with Makers but does not independently establish the dump's acquisition path or prove byte-for-byte equivalence with a live Makers read. Source provenance remains receipt-backed, not independently live-attested.

## Statement recovery result

| Applied version | Ledger statements | Reconstructed statements | Candidate SHA-256 | Source comparison |
|---|---:|---:|---|---|
| `20261001113245` | 51 | 51 | `a6af5b0044770575df47c09740b3ab844e8600e278b9a48118cc45f2850187b0` | ARCHIVED FILE IS SERIALIZED; 51/51 LEDGER STATEMENTS RECONSTRUCTED IN ORDER; NOT SOURCE-BYTE IDENTICAL |
| `20261002010000` | 15 | 15 | `9c242b56f420e3d3da70d8498a706a02e44134b35923fc7b56017db51daa5462` | 15/15 STATEMENTS MATCH ARCHIVED SOURCE AFTER OUTER-WHITESPACE TRIM |
| `20261002020000` | 23 | 23 | `aa71d71f871940415855672b80040d9913c21bfd2f6ed6b3ffbcaec017170b13` | 23/23 STATEMENTS MATCH ARCHIVED SOURCE AFTER OUTER-WHITESPACE TRIM |
| `20261005080000` | 20 | 20 | `2c39a77b3e4b3703c1abd28ea0ae36df3cfaee96407d89f1d41f9988c8dce62d` | 20/20 STATEMENTS MATCH ARCHIVED SOURCE AFTER OUTER-WHITESPACE TRIM |
| `20261018105548` | 25 | 25 | `ece3b644e080df20bf84e6f1e377cd14a21fbde0096cd0f8e707b53e2364893a` | 25/25 STATEMENTS MATCH ARCHIVED SOURCE AFTER OUTER-WHITESPACE TRIM |
| `20261028183513` | 52 | 52 | `15f6a0b662ce35fce9cad49e6e1bccd677b9600b48a918b5e627776b509d1bce` | 52/52 STATEMENTS MATCH ARCHIVED SOURCE AFTER OUTER-WHITESPACE TRIM |
| `20261127130157` | 7 | 7 | `680c31bb405adc184811258c8296e7a6671e9bcb2666a0ca318e4d44c18a185b` | 7/7 LEDGER STATEMENTS RECONSTRUCTED IN ORDER; SOURCE FILE HAS A SEPARATE EXACT APPLY RECEIPT; RECONSTRUCTED FILE IS NOT BYTE-IDENTICAL |
| `20261202204609` | 1 | 3 | `961104b7ee7f1c3485fdba7cf99752912dfd7bd70180213e7de31f7081461ac7` | EXACT BYTE SHA-256 MATCH TO THE CANONICAL APPLIED MIGRATION FILE |

### Key findings

1. The earliest archived migration `20261001113245` contains serialized `","` separators instead of a normal SQL statement stream. Its ledger entry retains 51 parsed SQL statements. The recovered candidate replays those 51 statement strings in order; a SQL-aware splitter read the candidate back as 51 statements and every statement matched the ledger payload after trimming only outer whitespace. This is a source-recovery reconstruction, not byte identity with the malformed archived file.
2. The next five archived migration files (versions `20261002010000` through `20261028183513`) matched their ledger statement arrays at the statement-content level: 15/15, 23/23, 20/20, 25/25 and 52/52 respectively, after trimming only outer whitespace around each statement. The reconstructed files preserve those statement contents and order, but their hashes are not represented as the historical source-file hashes.
3. Version `20261127130157` has seven ordered ledger statements. Its original 7,641-byte source file has a separate recorded apply/source SHA-256; the recovered candidate is not claimed byte-identical to that file.
4. Version `20261202204609` is a decisive exact check: the single SQL script recovered from the ledger has the same 9,414-byte size and SHA-256 as the canonical applied KYC ACL migration file (`961104b7...61ac7`).

## Candidate files and safety

The eight files in this folder are deliberately named `*_LEDGER_RECOVERED_CANDIDATE.sql`. They are **not** placed under `supabase/migrations/`, not committed to the canonical app repository, and not authorized for Makers or any hosted environment. Their purpose is bounded source recovery and the next Disposable qualification only.

The source helper `recover_migration_ledger_statements.py` reproduces extraction from a supplied dump. `LEDGER_RECOVERY_MANIFEST.json` records exact dump identity, per-candidate hashes and statement counts. The original 78.7 MB database dump is not included in this package.

## What this does not prove

- It does not prove the capture process for the dump or replace a fresh live Makers read.
- It does not reconstruct the missing original Git history.
- It does not prove all eight recovered scripts apply over the R35B snapshot.
- It does not prove canonical blank-to-current rebuild, full current Makers schema equivalence, application runtime behavior, or production readiness.
- It does not change Makers, `craftsmen-lab`, GitHub `main`, production migration history, ACLs, Auth, Realtime, Storage or Edge Functions.

## Next P0 gate

Run a **new unique Disposable Supabase local stack** using the already hash-verified R35B data-free public/private snapshot as the initial schema state, with the exact previously qualified one-line `CREATE SCHEMA public` → `CREATE SCHEMA IF NOT EXISTS public` restore transform and unchanged source. Apply the eight ledger-recovered candidates in recorded order through the local Supabase migration lifecycle only, then capture an independent object/ACL/RLS/function/trigger inventory and compare it with a data-free expected schema inventory derived from the 2026-12-02 dump. Keep the candidates outside canonical `main`; do not dispatch anything to Makers. The existing R46 result proves snapshot restore only, not this chain replay. The chain replay remains `NOT_RUN`.

**P0 remains OPEN.**
