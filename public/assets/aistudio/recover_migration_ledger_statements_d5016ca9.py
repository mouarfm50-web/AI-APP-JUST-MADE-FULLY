#!/usr/bin/env python3
"""Recover only the Supabase app migration statement arrays from a pg_dump.

This reads one existing database dump but never exports application table data.
It writes versioned SQL candidates outside supabase/migrations. The output is a
reconstruction from schema_migrations.statements, not a byte-for-byte claim for
historical source files (except where a separate exact hash comparison passes).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def copy_unescape(value: str) -> str:
    """Decode PostgreSQL COPY text-format field escaping."""
    out: list[str] = []
    i = 0
    escapes = {
        "b": "\b", "f": "\f", "n": "\n", "r": "\r",
        "t": "\t", "v": "\v", "\\": "\\",
    }
    while i < len(value):
        ch = value[i]
        if ch != "\\":
            out.append(ch)
            i += 1
            continue
        i += 1
        if i >= len(value):
            raise ValueError("Trailing backslash in COPY field")
        ch = value[i]
        i += 1
        if ch in escapes:
            out.append(escapes[ch])
        elif ch in "01234567":
            digits = ch
            while i < len(value) and len(digits) < 3 and value[i] in "01234567":
                digits += value[i]
                i += 1
            out.append(chr(int(digits, 8)))
        elif ch == "x":
            digits = ""
            while i < len(value) and len(digits) < 2 and value[i] in "0123456789abcdefABCDEF":
                digits += value[i]
                i += 1
            out.append(chr(int(digits, 16)) if digits else "x")
        else:
            # COPY treats any other escaped character as that character.
            out.append(ch)
    return "".join(out)


def parse_pg_text_array(value: str) -> list[str]:
    """Parse a one-dimensional PostgreSQL text[] output representation."""
    if not (value.startswith("{") and value.endswith("}")):
        raise ValueError("Expected PostgreSQL text[] representation")
    i, end = 1, len(value) - 1
    if i == end:
        return []
    items: list[str] = []
    while i < end:
        if value[i] == '"':
            i += 1
            part: list[str] = []
            while i < end:
                ch = value[i]
                i += 1
                if ch == '"':
                    break
                if ch == "\\":
                    if i >= end:
                        raise ValueError("Trailing escape in array element")
                    part.append(value[i])
                    i += 1
                else:
                    part.append(ch)
            else:
                raise ValueError("Unterminated quoted array element")
            items.append("".join(part))
        else:
            part = []
            while i < end and value[i] != ",":
                ch = value[i]
                i += 1
                if ch == "\\":
                    if i >= end:
                        raise ValueError("Trailing escape in unquoted array element")
                    part.append(value[i])
                    i += 1
                else:
                    part.append(ch)
            items.append("".join(part))
        if i < end:
            if value[i] != ",":
                raise ValueError(f"Expected array delimiter at offset {i}")
            i += 1
    return items


def split_sql_statements(source: str) -> list[str]:
    """Split top-level SQL statements, retaining text but excluding semicolons."""
    parts: list[str] = []
    start = 0
    i = 0
    n = len(source)
    state = "normal"
    dollar_tag: str | None = None
    block_depth = 0
    escape_string = False

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if state == "normal":
            if ch == "'":
                escape_string = (
                    i > 0 and source[i - 1] in "Ee"
                    and (i < 2 or not (source[i - 2].isalnum() or source[i - 2] == "_"))
                )
                state = "single"
                i += 1
                continue
            if ch == '"':
                state = "double"
                i += 1
                continue
            if ch == "-" and nxt == "-":
                state = "line"
                i += 2
                continue
            if ch == "/" and nxt == "*":
                state = "block"
                block_depth = 1
                i += 2
                continue
            if ch == "$":
                j = i + 1
                while j < n and (source[j].isalnum() or source[j] == "_"):
                    j += 1
                if j < n and source[j] == "$":
                    dollar_tag = source[i : j + 1]
                    state = "dollar"
                    i = j + 1
                    continue
            if ch == ";":
                parts.append(source[start:i])
                start = i + 1
            i += 1
            continue

        if state == "single":
            if escape_string and ch == "\\":
                i += 2
                continue
            if ch == "'":
                if nxt == "'":
                    i += 2
                    continue
                state = "normal"
            i += 1
            continue

        if state == "double":
            if ch == '"':
                if nxt == '"':
                    i += 2
                    continue
                state = "normal"
            i += 1
            continue

        if state == "line":
            if ch == "\n":
                state = "normal"
            i += 1
            continue

        if state == "block":
            if ch == "/" and nxt == "*":
                block_depth += 1
                i += 2
                continue
            if ch == "*" and nxt == "/":
                block_depth -= 1
                i += 2
                if block_depth == 0:
                    state = "normal"
                continue
            i += 1
            continue

        if state == "dollar":
            assert dollar_tag is not None
            if source.startswith(dollar_tag, i):
                i += len(dollar_tag)
                state = "normal"
                dollar_tag = None
                continue
            i += 1
            continue

    if state not in {"normal", "line"}:
        raise ValueError(f"Unterminated SQL lexical state: {state}")
    parts.append(source[start:])
    return parts


def load_copy_rows(dump_path: Path) -> list[dict[str, str | None]]:
    rows: list[dict[str, str | None]] = []
    lines = dump_path.read_text(encoding="utf-8").splitlines()
    try:
        start = next(i + 1 for i, line in enumerate(lines)
                     if line.startswith("COPY supabase_migrations.schema_migrations ("))
    except StopIteration as exc:
        raise ValueError("schema_migrations COPY block not found") from exc

    for line_no, line in enumerate(lines[start:], start=start + 1):
        if line == "\\.":
            break
        fields = line.split("\t")
        if len(fields) != 6:
            raise ValueError(f"Unexpected COPY field count at line {line_no}: {len(fields)}")
        fields = [None if field == r"\N" else copy_unescape(field) for field in fields]
        version, statements, name, created_by, idempotency_key, rollback = fields
        if version is None or not re.fullmatch(r"\d{14}", version):
            # Keep UUID/system rows out of the application migration set.
            continue
        if statements is None:
            raise ValueError(f"Missing statements array for migration {version}")
        parsed = parse_pg_text_array(statements)
        rows.append({
            "version": version,
            "name": name,
            "created_by": created_by,
            "idempotency_key": idempotency_key,
            "statements": parsed,
            "statement_array_sha256": sha256(statements.encode("utf-8")),
            "rollback_is_null": rollback is None,
        })
    return rows


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("dump", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if not args.dump.is_file():
        parser.error("dump file does not exist")
    args.output.mkdir(parents=True, exist_ok=True)

    rows = load_copy_rows(args.dump)
    manifest: list[dict[str, object]] = []
    for row in rows:
        version = str(row["version"])
        name = str(row["name"] or "unnamed")
        statements = row["statements"]
        assert isinstance(statements, list)
        # R64/KYC was stored as one complete script, whose exact byte SHA is retained.
        # Earlier migrations were persisted as parsed statements with delimiters removed.
        if len(statements) == 1:
            sql = statements[0]
            assembly = "SINGLE_STORED_SCRIPT"
        else:
            sql = ";\n".join(statements[:-1])
            if statements:
                sql += ";\n" + statements[-1]
                # The identity-bridge ledger array ends with the transaction command
                # COMMIT; other recovered arrays end in their trailing comment block.
                if statements[-1].strip().upper() == "COMMIT":
                    sql += ";\n"
            assembly = "STATEMENTS_REJOINED_WITH_TOP_LEVEL_SEMICOLONS"

        filename = f"{version}_{name}_LEDGER_RECOVERED_CANDIDATE.sql"
        destination = args.output / filename
        destination.write_text(sql, encoding="utf-8", newline="")

        # Only use the splitter to validate recoverability and statement ordering.
        split = split_sql_statements(sql)
        nonempty = [part for part in split if part.strip()]
        matches = None
        if len(statements) > 1:
            matches = sum(1 for a, b in zip(statements, nonempty) if a.strip() == b.strip())

        manifest.append({
            "version": version,
            "name": name,
            "file": filename,
            "ledger_statement_count": len(statements),
            "reconstructed_statement_count": len(nonempty),
            "statement_content_pair_matches_after_outer_whitespace_trim": matches,
            "reconstruction_method": assembly,
            "reconstructed_bytes": destination.stat().st_size,
            "reconstructed_sha256": sha256(destination.read_bytes()),
            "ledger_statement_array_sha256": row["statement_array_sha256"],
            "created_by_present": row["created_by"] is not None,
            "idempotency_key_present": row["idempotency_key"] is not None,
        })

    result = {
        "artifact": "P0_MAKERS_MIGRATION_LEDGER_STATEMENT_RECOVERY_CANDIDATES",
        "source_dump_filename": args.dump.name,
        "source_dump_bytes": args.dump.stat().st_size,
        "source_dump_sha256": sha256(args.dump.read_bytes()),
        "source_scope": "supabase_migrations.schema_migrations COPY block only; application row data not exported",
        "migration_count": len(manifest),
        "disposition": "RECOVERY_CANDIDATES_ONLY_NOT_CANONICAL_MIGRATIONS",
        "migrations": manifest,
    }
    (args.output / "LEDGER_RECOVERY_MANIFEST.json").write_text(
        json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(json.dumps({
        "migration_count": len(manifest),
        "source_dump_sha256": result["source_dump_sha256"],
        "results": [
            {k: m[k] for k in ("version", "ledger_statement_count", "reconstructed_statement_count",
                               "statement_content_pair_matches_after_outer_whitespace_trim",
                               "reconstructed_bytes", "reconstructed_sha256")}
            for m in manifest
        ]
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
