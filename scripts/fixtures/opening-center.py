# Copyright 2026 harrylabsj
# SPDX-License-Identifier: Apache-2.0
"""Isolated worker test. No HTTP listener, real signing key or host connection."""
import json
import os
import sys

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from kiwi_catalog.services.opening_issuer import issue

fixture = json.load(sys.stdin)
authority = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(fixture["testSeed"]))
os.environ.update({
    "KIWI_CATALOG_PUBLIC_BASE_URL": "https://catalog.example",
    "KIWI_CATALOG_OPENING_PUBLIC_KEY_HEX": fixture["issuer"],
    "KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX": fixture["host"],
    "KIWI_CATALOG_OPENING_ARTIFACT_DIGEST": fixture["release"],
})
print(issue(fixture["db"], fixture["evidence"], fixture["signature"], sign=authority.sign))
