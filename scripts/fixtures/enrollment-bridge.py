# Copyright 2026 harrylabsj
# SPDX-License-Identifier: Apache-2.0
"""Local cross-repository test transport; ephemeral accounts/keys only."""
import asyncio
import base64
import http.client
import json
import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

config = json.loads(Path(sys.argv[1]).read_text())
os.environ.update({
    "KIWI_CATALOG_EMAIL_VERIFICATION_MODE": "console",
    "KIWI_CATALOG_PUBLIC_BASE_URL": "https://catalog.example",
    "KIWI_CATALOG_PUBLIC_ORIGIN": "https://catalog.example",
    "KIWI_CATALOG_CONNECTOR_TOKEN": "isolated-recovery-test",
    "KIWI_CATALOG_CONNECTOR_RETURN_URLS": "https://connector.kiwi.example",
    "KIWI_CATALOG_OWNER_TOKEN_SECRET": "cross-test-only-owner-secret",
    "KIWI_CATALOG_ISSUER_KEY_FILE": config["issuer"],
    "KIWI_CATALOG_ISSUER_KID": "cross-test-issuer",
    "KIWI_CATALOG_ISSUER_KEYS_FILE": "",
    "KIWI_CATALOG_ADMIN_TOKEN": "cross-test-only-admin",
    "KIWI_CATALOG_OPENING_RECEIPTS": config.get("openingDir", ""),
    "KIWI_CATALOG_OPENING_PUBLIC_KEY_HEX": config.get("openingPublicKey", ""),
})
if "claimFixture" in config:
    os.environ.update({
        "KIWI_CATALOG_OWNER_PINS": json.dumps(config["claimFixture"]["pins"]),
        "KIWI_CATALOG_ACCESS_CONFIG_KEYS_JSON": json.dumps({"local": config["claimFixture"]["key"]}),
        "KIWI_CATALOG_ACCESS_CONFIG_ACTIVE_KEY_ID": "local",
    })
from kiwi_catalog.api.app import create_catalog_app
from kiwi_catalog.discovery.fetcher import FetchResult

request = json.load(sys.stdin)
app = create_catalog_app(config["db"])


def loopback_post(url, path, raw, headers):
    # All test traffic terminates on the one local runtime, including the
    # real challenge and signed buyer message. Never use a supplied hostname.
    port = config["loopbackRuntimePort"]
    assert type(port) is int and 1024 <= port <= 65535
    assert path in ("/.well-known/kiwi-binding-challenge", "/a2a")
    assert url == "https://kiwi-fixture.app.workbuddy.host" + path
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("POST", path, body=raw, headers=headers)
        response = connection.getresponse()
        data = response.read()
        return FetchResult(url=url, status_code=response.status, body=data.decode(),
                           raw_bytes=data, fetched_at=0)
    finally:
        connection.close()


def inquiry_post(self, url, raw, headers, **kwargs):
    return loopback_post(url, "/a2a", raw, headers)


def challenge_post(self, url, body, **kwargs):
    origin = "https://kiwi-fixture.app.workbuddy.host" if "openingDir" in config or "claimFixture" in config else "https://runtime.example"
    expected = origin + "/.well-known/kiwi-binding-challenge"
    if "claimFixture" in config:
        expected += "?sharecode=" + config["claimFixture"]["testAccess"]
    assert url == expected, "wrong binding challenge target"
    if "loopbackRuntimePort" in config:
        return loopback_post(url, "/.well-known/kiwi-binding-challenge",
                             json.dumps(body).encode(), {"Content-Type": "application/json"})
    result = subprocess.run(
        ["node", config["responder"], sys.argv[1]],
        input=json.dumps(body), text=True, capture_output=True, check=True,
    )
    response = json.loads(result.stdout.strip().splitlines()[-1])
    return FetchResult(url=url, status_code=response["status"], body=json.dumps(response["body"]),
                       raw_bytes=json.dumps(response["body"]).encode(), fetched_at=0)


async def call():
    messages = []
    raw = json.dumps(request.get("body", {})).encode() if "body" in request else b""
    if "signedMessage" in request:
        assert "loopbackRuntimePort" in config and request["path"].endswith("/public-inquiry")
        raw = base64.b64decode(request["signedMessage"], validate=True)
    async def receive():
        return {"type": "http.request", "body": raw, "more_body": False}
    async def send(msg):
        messages.append(msg)
    headers = [(key.lower().encode(), str(value).encode()) for key, value in request.get("headers", {}).items()]
    target = urlsplit(request["path"])
    await app({"type": "http", "method": request["method"], "path": target.path,
               "query_string": target.query.encode(), "headers": headers, "scheme": "https", "http_version": "1.1",
               "client": ("198.51.100.27", 10000), "server": ("catalog.example", 443)}, receive, send)
    start = next(msg for msg in messages if msg["type"] == "http.response.start")
    content = b"".join(msg.get("body", b"") for msg in messages if msg["type"] == "http.response.body")
    return {"status": start["status"], "headers": {k.decode(): v.decode() for k, v in start["headers"]},
            "text": content.decode()}


with (
    patch("kiwi_catalog.discovery.fetcher.ProfileFetcher.post_json", challenge_post),
    patch("kiwi_catalog.discovery.fetcher.ProfileFetcher.post_signed_a2a", inquiry_post),
):
    print(json.dumps(asyncio.run(call())))
