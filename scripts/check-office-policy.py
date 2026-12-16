#!/usr/bin/python3 -I
"""CI stand-in for soffice, launched through the production conversion path."""
import errno
import os
from pathlib import Path
import socket
import sys

assert os.geteuid() == 10001
assert "OFFICE_TEST_MARKER" not in os.environ
source = Path(sys.argv[-1])
assert source.parent.parent == Path.home()
assert source.read_bytes() == b"{\\rtf1 sample}"

# Inside the image's jail /app and /proc do not exist; outside it they do.
# Every one that exists must be refused. Check file opens, not just mode bits.
required = ("/etc/passwd", "/var/tmp/other-workspace")
for name in ("/app/package.json", "/proc/self/status", *required):
    if name not in required and not os.path.exists(name):
        continue
    try:
        with open(name, "rb"):
            raise AssertionError(f"unexpected read permission for {name}")
    except PermissionError:
        pass

# Even a container with --network none normally permits socket creation.
# The launcher's filter must deny it before any connection is attempted.
for family in (socket.AF_INET, socket.AF_INET6):
    try:
        with socket.socket(family):
            raise AssertionError("unexpected network socket permission")
    except PermissionError as error:
        assert error.errno == errno.EPERM

source.with_suffix(".pdf").write_bytes(b"isolated")
