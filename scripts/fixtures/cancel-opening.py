# Copyright 2026 harrylabsj
# SPDX-License-Identifier: Apache-2.0
"""Only the disposable store journey invokes the local provisioner directly."""
import json
import os
import sys
from pathlib import Path

from kiwi_catalog.db.session import db_session
from kiwi_catalog.services.store_opening import cancel_opening

config_path = Path(sys.argv[1]).resolve()
root = config_path.parent
config = json.loads(config_path.read_text())
assert root.name.startswith(".journey-") and root.parent == Path(__file__).resolve().parents[2]
assert Path(config["db"]).resolve() == root / "catalog.sqlite"
assert Path(config["openingDir"]).resolve() == root / "approvals"
os.environ.update({
    "KIWI_CATALOG_PUBLIC_BASE_URL": "https://catalog.example",
    "KIWI_CATALOG_OPENING_RECEIPTS": config["openingDir"],
    "KIWI_CATALOG_OPENING_PUBLIC_KEY_HEX": config["openingPublicKey"],
})
enrollment = sys.argv[2]
changed = sys.argv[3] == "cancel"
assert cancel_opening(config["db"], enrollment) == {"status": "canceled", "changed": changed}
with db_session(config["db"]) as conn:
    assert [row[0] for row in conn.execute("select status from enrollments")] == ["canceled"]
    assert [row[0] for row in conn.execute("select status from runtime_bindings")] == ["revoked"]
    assert conn.execute("select count(*) from agent_card_versions").fetchone()[0] == 1
    assert conn.execute("select count(*) from card_publications").fetchone()[0] == 0
    assert conn.execute("select count(*) from commerce_listings").fetchone()[0] == 0
    assert conn.execute("select count(*) from audit_events where event='store_opening_canceled'").fetchone()[0] == 1
