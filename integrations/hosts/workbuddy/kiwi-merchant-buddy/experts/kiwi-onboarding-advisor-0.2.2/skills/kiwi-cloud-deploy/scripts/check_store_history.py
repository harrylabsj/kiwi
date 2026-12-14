"""Compare private stopped store copies without opening a writable SQLite connection."""
from contextlib import closing
from itertools import zip_longest
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys


class Hold(Exception):
    pass


# Only persistent business records. Session timers, ownership leases, SQLite
# page layout and schema migration bookkeeping may change across startups.
GROUPS = {
    "orders": {
        "order_records_v2": {"record_id", "merchant_id", "external_order_id", "total_minor"},
        "order_lines_v2": {"record_id", "line_id", "sku", "quantity", "amount_minor"},
        "order_events_v2": {"record_id", "event_id"},
        "order_attributions_v2": {"record_id", "attribution_id"},
        "refunds_v2": {"record_id", "merchant_id", "refund_row_id", "amount_minor"},
        "manual_order_revisions": {"record_id", "merchant_id", "revision"},
    },
    "approvals": {
        "action_candidates": {"principal_id", "candidate_id", "status", "arguments_hash"},
        "workbench_approval_decisions": {"merchant_id", "candidate_id", "decision", "operation_id"},
        "workbench_approval_operations": {"merchant_id", "operation_id", "status"},
        "workbench_approval_outbox": {"merchant_id", "operation_id", "status"},
        "workbench_reconciliation_jobs": {"merchant_id", "operation_id", "status"},
    },
    "operations": {
        "merchant_operating_plans": {"merchant_id", "plan_id", "sku", "status"},
        "merchant_operating_plan_events": {"plan_id"},
        "followup_tasks": {"merchant_id", "task_id", "status"},
    },
}


def private_stamp(path, directory=False):
    info = path.lstat()
    valid = stat.S_ISDIR(info.st_mode) if directory else (
        stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size > 0)
    if not valid or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise Hold("private_copy_required")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def inspect(root):
    if not root.is_absolute() or root.resolve(strict=True) != root:
        raise Hold("private_copy_required")
    files = {root: private_stamp(root, True)}
    for name in ("state.sqlite", "merchant-identity.json", "products.json"):
        files[root / name] = private_stamp(root / name)
    # immutable=1 ignores journals. Never compare an uncheckpointed copy.
    for suffix in ("-wal", "-shm", "-journal"):
        if os.path.lexists(root / ("state.sqlite" + suffix)):
            raise Hold("database_not_settled")
    return files


def connect(root):
    uri = (root / "state.sqlite").as_uri() + "?mode=ro&immutable=1"
    db = sqlite3.connect(uri, uri=True)
    try:
        db.executescript("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;")
        if db.execute("PRAGMA quick_check(1)").fetchone() != ("ok",):
            raise Hold("database_invalid")
        return db
    except Exception:
        db.close()
        raise


def columns(db, name):
    found = db.execute("SELECT type FROM sqlite_master WHERE name=?", (name,)).fetchone()
    if not found:
        return None
    if found != ("table",):
        raise Hold("schema_unverified")
    # Table names only come from GROUPS.
    fields = list(db.execute(f'PRAGMA table_info("{name}")'))
    keys = sorted((f[5], f[1]) for f in fields if f[5])
    if not keys:
        raise Hold("schema_unverified")
    return sorted(f[1] for f in fields), [key for _, key in keys]


def quoted(names):
    return ", ".join('"' + n.replace('"', '""') + '"' for n in names)


def compare_table(left, right, name, required, group):
    a, b = columns(left, name), columns(right, name)
    if name == "manual_order_revisions" and not a:
        # This table was introduced later. An empty new table is compatible.
        if b and (not required.issubset(b[0]) or right.execute(
                "SELECT 1 FROM manual_order_revisions LIMIT 1").fetchone()):
            raise Hold("orders_changed")
        return
    if not a or a != b or not required.issubset(a[0]):
        raise Hold("schema_unverified")
    query = f'SELECT {quoted(a[0])} FROM "{name}" ORDER BY {quoted(a[1])}'
    for before, after in zip_longest(left.execute(query), right.execute(query)):
        if before != after or any(type(x) is not type(y) for x, y in zip(before, after)):
            raise Hold(group + "_changed")


def check_profile(path, owner, principal):
    # Fail closed on YAML forms we cannot recognize. No implicit fallback
    # from runtime identity to an unrelated application's configuration.
    lines = path.read_text(encoding="utf-8").splitlines()
    for key, expected in (("owner_id", owner), ("agent_id", principal)):
        matches = [line.split(":", 1)[1].strip() for line in lines if line.startswith(key + ":")]
        if len(matches) != 1:
            raise Hold("identity_unverified")
        value = matches[0]
        if value.startswith('"'):
            value = json.loads(value)
        if value != expected:
            raise Hold("identity_unverified")


def compare(before, after, profile):
    initial = inspect(before), inspect(after)
    if (before == after or before in after.parents or after in before.parents or
            initial[0][before][:2] == initial[1][after][:2]):
        raise Hold("overlap")
    identity = (before / "merchant-identity.json").read_bytes()
    if identity != (after / "merchant-identity.json").read_bytes():
        raise Hold("identity_changed")
    shop = json.loads(identity)
    owner, principal = shop["owner_id"], shop["agent_id"]
    if not all(isinstance(value, str) and value.strip() for value in (owner, principal)):
        raise Hold("identity_unverified")
    check_profile(profile, owner, principal)
    products = (before / "products.json").read_bytes()
    if products != (after / "products.json").read_bytes():
        raise Hold("products_changed")
    catalog = json.loads(products)
    if (catalog.get("runtime_owner_id", catalog.get("merchant_id")) != owner or
            not isinstance(catalog.get("products"), list)):
        raise Hold("identity_unverified")
    with closing(connect(before)) as left, closing(connect(after)) as right:
        for db in (left, right):
            if not db.execute("SELECT 1 FROM principals WHERE principal_id=? AND owner_id=? AND role='merchant'",
                              (principal, owner)).fetchone():
                raise Hold("identity_unverified")
        for group, tables in GROUPS.items():
            for name, required in tables.items():
                compare_table(left, right, name, required, group)
    if initial != (inspect(before), inspect(after)):
        raise Hold("changed_during_check")


if __name__ == "__main__":
    try:
        if len(sys.argv) != 4:
            raise Hold("two_stopped_copies_required")
        compare(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]))
    except Exception as error:
        reason = str(error) if isinstance(error, Hold) else "unverified"
        print(json.dumps({"status": "hold", "reason": reason}))
        sys.exit(1)
    print(json.dumps({"status": "matched"}))
