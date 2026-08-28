#!/usr/bin/env python3
"""Patch the known ReDroid 15 x86_64 YV12 fatal branches.

This is deliberately locked to one verified SurfaceFlinger binary. Invalid
YV12 textures remain invalid (and may render black), but no longer abort the
system compositor and restart Android.
"""

from hashlib import sha256
from pathlib import Path
import subprocess
import sys

EXPECTED_SHA256 = {
    # Binary as read from the immutable nb2 image layer.
    "bf8d31431a82d666258c48934910cae8546969baad87add4e9076ae6d7eb38eb",
    # Same Build ID/code as copied from the running overlay.
    "3eb61e6f796aea569609d7e943da4162ccccd6091d79b3ede6fa193779a339b7",
}
EXPECTED_BUILD_ID = "d3155959888e5bc33c29110df92d9cbe"
PATCHES = {
    0x23ECDE: bytes.fromhex("75 47"),
    0x23ECE3: bytes.fromhex("74 42"),
    0x23ECE8: bytes.fromhex("74 3d"),
}
NOP2 = bytes.fromhex("90 90")


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(f"usage: {sys.argv[0]} INPUT OUTPUT")
    source, target = map(Path, sys.argv[1:])
    data = bytearray(source.read_bytes())
    digest = sha256(data).hexdigest()
    if digest not in EXPECTED_SHA256:
        raise SystemExit(f"unexpected input sha256: {digest}")

    notes = subprocess.check_output(["readelf", "-n", str(source)], text=True)
    if f"Build ID: {EXPECTED_BUILD_ID}" not in notes:
        raise SystemExit("unexpected SurfaceFlinger Build ID")

    for offset, expected in PATCHES.items():
        actual = bytes(data[offset : offset + len(expected)])
        if actual != expected:
            raise SystemExit(
                f"unexpected bytes at 0x{offset:x}: {actual.hex()} != {expected.hex()}"
            )
        data[offset : offset + 2] = NOP2
        print(f"PATCHED=0x{offset:x}:{expected.hex()}->{NOP2.hex()}")

    target.write_bytes(data)
    print(f"INPUT_SHA256={digest}")
    print(f"OUTPUT_SHA256={sha256(data).hexdigest()}")
    print(f"BUILD_ID={EXPECTED_BUILD_ID}")


if __name__ == "__main__":
    main()
