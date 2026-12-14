# Copyright 2026 harrylabsj
# SPDX-License-Identifier: Apache-2.0
"""Lose one local reply, then recover through the packaged Catalog pair launcher."""
import json
import os
import select
import socket
import subprocess
import sys
import time
from contextlib import ExitStack
from pathlib import Path

db = Path(sys.argv[1]).resolve(strict=True)
assert db.parent.name.startswith(".journey-") and db.name == "catalog.sqlite"
assert os.environ["KIWI_CATALOG_PUBLIC_BASE_URL"] in {"https://catalog.example", "https://catalog.test"}
state = Path.home() / "private-results"
state.mkdir(mode=0o700)
key = bytearray(33)
assert sys.stdin.buffer.readinto(key) == 32


def launch(stack, role, args, descriptors):
    process = subprocess.Popen([sys.executable, "-m", "kiwi_catalog.scripts.opening_" + role, "--db", str(db), *args],
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               pass_fds=descriptors, bufsize=0)
    def cleanup():
        if process.poll() is None:
            process.kill()
        process.communicate(timeout=5)
    stack.callback(cleanup)
    return process


def event(child):
    assert select.select([child.stdout], [], [], 8)[0]
    return json.loads(child.stdout.readline(256))["event"]


def signer(stack, channel):
    reader, writer = os.pipe()
    try:
        with channel, os.fdopen(writer, "wb") as pipe:
            service = launch(stack, "signer", ["--key-fd", str(reader), "--channel-fd", str(channel.fileno()),
                             "--state-dir", str(state)], (reader, channel.fileno()))
            pipe.write(memoryview(key)[:32])
    finally:
        os.close(reader)
    assert event(service) == "signer_ready"
    return service


def worker(stack, channel):
    with channel:
        return launch(stack, "worker", ["--signer-fd", str(channel.fileno()), "--once"], (channel.fileno(),))


def finish(child, expected):
    out, err = child.communicate(timeout=8)
    assert child.returncode == expected and not err
    return [json.loads(row) for row in out.splitlines()]


try:
    # First pair: relay one request, then discard the entire response channel
    # after the signer commits. Neither child inherits the other's descriptors.
    with ExitStack() as stack:
        sender, server = socket.socketpair()
        receiver, client = socket.socketpair()
        with sender, receiver:
            service = signer(stack, server)
            scan = worker(stack, client)
            receiver.settimeout(8)
            with receiver.makefile("rb") as stream:
                line = stream.readline(16386)
            assert line.endswith(b"\n") and len(line) <= 16385
            sender.sendall(line)
            assert event(service) == "signer_recorded"
            service.kill()
            service.wait(timeout=4)
        assert {"event":"worker_failed"} in finish(scan, 1)
    time.sleep(1.1)
    # Recovery must go through the Catalog command, not a second test
    # implementation of child selection, channel setup or result delivery.
    with ExitStack() as stack:
        reader, writer = os.pipe()
        try:
            with os.fdopen(writer, "wb") as pipe:
                pair = launch(stack, "pair", ["--key-fd", str(reader), "--state-dir", str(state), "--once"],
                              (reader,))
                pipe.write(memoryview(key)[:32])
        finally:
            os.close(reader)
        events = finish(pair, 0)
        assert events[:2] == [{"event":"signer_ready"}, {"event":"opening_worker_ready"}]
        assert events[-1] == {"event":"opening_pair_stopped"}
        assert [e for e in events if e["event"].startswith("signer_")] == [
            {"event":"signer_ready"}, {"event":"signer_replayed"},
        ]
        assert [e for e in events if e["event"] == "opening_scan"] == [{"event":"opening_scan", "issued":1}]
finally:
    key[:] = bytes(len(key))
print(json.dumps({"signer_starts":2, "signer_requests":2, "external_signatures":1,
                  "original_signature_recovered":True, "signer_restarted":True,
                  "worker_signer_direct_channel":True, "catalog_pair_recovery":True}))
