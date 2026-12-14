"""Compare private stopped store copies without opening a writable SQLite connection."""
from contextlib import closing
from itertools import zip_longest
from hashlib import sha256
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
    "devices": {
        "workbench_webauthn_credentials": {"credential_id", "merchant_id", "actor_id", "sign_count", "revoked_at",
                                             "public_key_pem", "origin", "rp_id"},
        "workbench_webauthn_registrations": {"registration_id", "merchant_id", "actor_id", "used_at"},
        "workbench_confirmation_requests": {"confirmation_id", "merchant_id", "consumed_at"},
        "workbench_device_operations": {"operation_digest", "merchant_id", "actor_id", "completed_at"},
    },
    "operations": {
        "merchant_operating_plans": {"merchant_id", "plan_id", "sku", "status"},
        "merchant_operating_plan_events": {"plan_id"},
        "followup_tasks": {"merchant_id", "task_id", "status"},
    },
}


COLLECTION = {
    "alipay_collection_config": {"merchant_id", "version", "enabled", "recipient", "account", "qr_png_base64"},
    "alipay_collection_audit": {"version", "merchant_id", "actor_id", "enabled"},
    "alipay_collection_audit_changes": {"version", "recipient_changed", "account_changed", "qr_changed"},
}
AUTHORITY = {
    "owner_device_authority": {"singleton", "merchant_id", "actor_id", "origin", "public_key"},
    "owner_device_authorizations": {"grant_id", "target", "grant_digest", "withdrawn_at", "withdrawal_document"},
}
WEIXIN = {
    "owner_binding": {"singleton", "epoch", "principal", "fingerprint", "revision", "conversation"},
    "owner_turn": {"seq", "message_key", "epoch", "state"},
    "owner_agent_turn": {"seq"},
    "owner_followup_preference": {"principal", "style", "version"},
    "owner_reply_draft": {"id", "epoch", "version", "body"},
    "owner_reply_draft_discard": {"id", "discarded"},
    "owner_reconnect": {"next_key", "previous_key", "epoch", "committed"},
}
CHAT_DB = "owner-conversation.v1.sqlite"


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
    settled(root / "state.sqlite")
    return files


def settled(file):
    # immutable=1 ignores journals. Never compare an uncheckpointed copy.
    for suffix in ("-wal", "-shm", "-journal"):
        if os.path.lexists(str(file) + suffix):
            raise Hold("database_not_settled")


def connect(root, name="state.sqlite"):
    uri = (root / name).as_uri() + "?mode=ro&immutable=1"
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
    # Only the fixed business, device and channel table names are queried.
    fields = list(db.execute(f'PRAGMA table_info("{name}")'))
    keys = sorted((f[5], f[1]) for f in fields if f[5])
    if not keys:
        raise Hold("schema_unverified")
    return sorted(f[1] for f in fields), [key for _, key in keys]


def quoted(names):
    return ", ".join('"' + n.replace('"', '""') + '"' for n in names)


def compare_table(left, right, name, required, group):
    a, b = columns(left, name), columns(right, name)
    if name in {"manual_order_revisions", "workbench_device_operations", "owner_reconnect"} and not a:
        # An older store may predate these tables. A freshly introduced
        # table is compatible only while it has no records.
        if b and (not required.issubset(b[0]) or right.execute(f'SELECT 1 FROM "{name}" LIMIT 1').fetchone()):
            raise Hold(group + "_changed")
        return
    if not a or a != b or not required.issubset(a[0]):
        raise Hold("schema_unverified")
    query = f'SELECT {quoted(a[0])} FROM "{name}" ORDER BY {quoted(a[1])}'
    for before, after in zip_longest(left.execute(query), right.execute(query)):
        if before != after or any(type(x) is not type(y) for x, y in zip(before, after)):
            raise Hold(group + "_changed")


def check_protected_state(left, right, owner, principal):
    # Device signing authority is optional, but its history is not optional
    # once enabled. An empty or incomplete pair cannot attest continuity.
    presence = [bool(columns(db, name)) for db in (left, right) for name in AUTHORITY]
    if any(presence):
        if not all(presence):
            raise Hold("devices_changed")
        for name, required in AUTHORITY.items():
            compare_table(left, right, name, required, "devices")
        pins = left.execute("SELECT merchant_id,actor_id FROM owner_device_authority").fetchall()
        if pins != [(owner, principal)]:
            raise Hold("identity_unverified")
    # Without HTTPS and signed A2A the Runtime never creates these tables.
    # Enabling support may create empty tables, never extra payment records.
    old = [bool(columns(left, name)) for name in COLLECTION]
    new = [bool(columns(right, name)) for name in COLLECTION]
    if not any(old) and not any(new):
        return
    if not all(new) or (any(old) and not all(old)):
        raise Hold("collection_changed")
    for name, required in COLLECTION.items():
        if all(old):
            compare_table(left, right, name, required, "collection")
        elif not required.issubset(columns(right, name)[0]) or right.execute(
                f'SELECT 1 FROM "{name}" LIMIT 1').fetchone():
            raise Hold("collection_changed")
    if not any(old):
        return
    # Audit order is meaningful even when the same records exist on both sides.
    for db in (left, right):
        current = db.execute("SELECT version,enabled FROM alipay_collection_config WHERE merchant_id=?",
                             (owner,)).fetchone()
        latest = db.execute("""SELECT a.version,a.enabled,a.actor_id,c.version FROM alipay_collection_audit a
            LEFT JOIN alipay_collection_audit_changes c ON a.version=c.version
            WHERE a.merchant_id=? ORDER BY a.rowid DESC LIMIT 1""", (owner,)).fetchone()
        if current or latest:
            if not current or latest != (*current, principal, current[0]):
                raise Hold("collection_changed")


def weixin_files(root, owner):
    parent = root / "weixin-workbench"
    directory = parent / sha256(owner.encode()).hexdigest()
    files = {}
    if os.path.lexists(parent):
        files[parent] = private_stamp(parent, True)
        if os.path.lexists(directory):
            files[directory] = private_stamp(directory, True)
            for name in ("credentials.json", "sync.json", CHAT_DB):
                file = directory / name
                if os.path.lexists(file):
                    files[file] = private_stamp(file)
            settled(directory / CHAT_DB)
        elif any(parent.iterdir()):
            raise Hold("weixin_changed")
    return directory, files


def compare_weixin(a, b, principal):
    first, second = a[0], b[0]
    active = {p.name for p in a[1] if p.parent == first}
    if active != {p.name for p in b[1] if p.parent == second}:
        raise Hold("weixin_changed")
    if active:
        if active not in ({CHAT_DB}, {CHAT_DB, "credentials.json", "sync.json"}):
            raise Hold("weixin_changed")
        for name in active - {CHAT_DB}:
            if (first / name).read_bytes() != (second / name).read_bytes():
                raise Hold("weixin_changed")
        with closing(connect(first, CHAT_DB)) as left, closing(connect(second, CHAT_DB)) as right:
            for name, required in WEIXIN.items():
                compare_table(left, right, name, required, "weixin")
            expected = [(principal,)] if "credentials.json" in active else []
            if left.execute("SELECT principal FROM owner_binding").fetchall() != expected:
                raise Hold("weixin_changed")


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
    # A nested channel file may change without changing the store root's mtime.
    channels = weixin_files(before, owner), weixin_files(after, owner)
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
        check_protected_state(left, right, owner, principal)
    compare_weixin(*channels, principal)
    if channels != (weixin_files(before, owner), weixin_files(after, owner)):
        raise Hold("changed_during_check")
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
    print(json.dumps({"status": "matched", "scope": "business_devices_channels_v1"}))
