#!/usr/bin/env python3
"""Patch the ARM64 Android 15 YV12 fatal branches in surfaceflinger and libhwui.

Locked to the exact binaries extracted from omni-redroid:15-pixel6 (base
redroid/redroid:15.0.0_64only-latest arm64, June 2025). Every offset is
asserted against original instruction bytes and GNU Build ID before writing;
a mismatch aborts without producing output.

surfaceflinger (ReDroid issue #920, BuildID 8baea468e0e28cc452a0dd28edea7b19):
  GaneshBackendTexture error branches at 0x251c6c/0x251c70/0x251c74 redirected
  from the fatal assert block (0x251cd0) to the function epilogue (0x251cb0).
  Invalid YV12 layers render black instead of restarting the compositor.

libhwui (BuildID ea1e16e9ac3b3496d084b1cf16e570f7):
  AutoBackendTextureRelease ctor aborts via LOG_ALWAYS_FATAL("Invalid
  GrBackendTexture") at 0x2ceb10 when the EGL image import of a YV12
  AHardwareBuffer fails (EGL_BAD_PARAMETER on gralloc.redroid arm64), killing
  the app RenderThread (TikTok crash loop). The abort block entered by the
  validity-check TBZ at 0x2cea78 (0x2ceaf0..0x2ceb10) is rewritten in place
  into a safe-return stub; the TBZ and the canary-failure path are untouched,
  so valid textures keep the original path. The stub makes the
  half-constructed object safe for the caller's later unref(true):
    mDeleteProc(+0x100) = address of a real RET (0x2ceac4), callable with any
    context; mUpdateProc(+0x108) = 0 and mImageCtx(+0x110) = 0 (never invoked
    while the texture is invalid); then it returns through the epilogue
    (0x2ceaac) with mBackendTexture zero-initialized (invalid).
  The app survives; TextureView video layers draw black, all other UI renders.
"""

from hashlib import sha256
from pathlib import Path
import struct
import subprocess
import sys

TARGETS = {
    "surfaceflinger": {
        "sha256": "c5f54e4ad4f46d15305e452fdacfd9bd272c903977f3913ddf53987d1fe0e6de",
        "build_id": "8baea468e0e28cc452a0dd28edea7b19",
        "patches": {
            0x251C6C: (bytes.fromhex("21030054"), bytes.fromhex("21020054")),
            0x251C70: (bytes.fromhex("04030034"), bytes.fromhex("04020034")),
            0x251C74: (bytes.fromhex("e5020034"), bytes.fromhex("e5010034")),
        },
    },
    "libhwui": {
        "sha256": "443bb5908f2d29cb9675b6e8b419d908dc5cf82ee91a06d66ed246ce2a2b43eb",
        "build_id": "ea1e16e9ac3b3496d084b1cf16e570f7",
        "patches": {
            # In-place rewrite of the "Invalid GrBackendTexture" abort block
            # (0x2ceaf0.., entered only by the TBZ at 0x2cea78; its trailing
            # bl __android_log_assert is noreturn, so the block is a dead end
            # we can own). The TBZ itself stays intact — valid textures keep
            # the original path — and the canary-failure path at 0x2ceb14
            # (bl __stack_chk_fail) is untouched.
            0x2CEAF0: (bytes.fromhex("e3134429"), bytes.fromhex("08000090")),  # adrp x8,#0 (page 0x2ce000)
            0x2CEAF4: (bytes.fromhex("e5fe4ed3"), bytes.fromhex("08112b91")),  # add x8,x8,#0xac4 -> RET at 0x2ceac4
            0x2CEAF8: (bytes.fromhex("60ecffb0"), bytes.fromhex("888200f9")),  # str x8,[x20,#0x100]  mDeleteProc=&ret
            0x2CEAFC: (bytes.fromhex("00c41391"), bytes.fromhex("9f8600f9")),  # str xzr,[x20,#0x108] mUpdateProc=0
            0x2CEB00: (bytes.fromhex("61ebffd0"), bytes.fromhex("9f8a00f9")),  # str xzr,[x20,#0x110] mImageCtx=0
            0x2CEB04: (bytes.fromhex("217c0791"), bytes.fromhex("eaffff17")),  # b 0x2ceaac (ctor epilogue)
            # 0x2ceb08/0c/10 (adrp/add/bl assert) become unreachable dead code.
        },
    },
}


def verify_and_patch(name: str, source: Path, target: Path) -> None:
    spec = TARGETS[name]
    data = bytearray(source.read_bytes())
    digest = sha256(data).hexdigest()
    if digest != spec["sha256"]:
        raise SystemExit(f"{name}: unexpected sha256 {digest}")
    notes = subprocess.check_output(["readelf", "-n", str(source)], text=True)
    if f"Build ID: {spec['build_id']}" not in notes:
        raise SystemExit(f"{name}: unexpected Build ID")
    for offset, (expected, replacement) in spec["patches"].items():
        actual = bytes(data[offset:offset + 4])
        if actual != expected:
            raise SystemExit(
                f"{name}: unexpected bytes at 0x{offset:x}: {actual.hex()} != {expected.hex()}"
            )
        data[offset:offset + 4] = replacement
        print(f"PATCHED {name} 0x{offset:x}: {expected.hex()} -> {replacement.hex()}")
    target.write_bytes(data)
    print(f"{name}: OUTPUT_SHA256={sha256(data).hexdigest()}")


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(f"usage: {sys.argv[0]} EXTRACT_DIR OUTPUT_DIR")
    extract, output = Path(sys.argv[1]), Path(sys.argv[2])
    output.mkdir(parents=True, exist_ok=True)
    verify_and_patch("surfaceflinger", extract / "surfaceflinger.orig", output / "surfaceflinger.patched")
    verify_and_patch("libhwui", extract / "libhwui.orig", output / "libhwui.patched")
    print("PATCH_ARM64_YV12_BINARIES=ok")


if __name__ == "__main__":
    main()
