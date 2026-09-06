#!/usr/bin/env python3
"""Rewrite ReDroid partition build.prop files to a consumer-phone identity.

Android composes ro.product.* and ro.build.fingerprint from every partition's
build.prop (system, product, system_ext, vendor, odm, odm_dlkm, vendor_dlkm). If
any one still carries the ReDroid values it can win, so every file is rewritten
with the same identity.

Only known identity keys are touched; every other line is passed through byte for
byte. Called by build-identity-image.sh.

Usage: patch-identity-props.py <props-dir> <identity.json>
"""
import json
import os
import re
import sys

PRODUCT_KEYS = ("model", "brand", "manufacturer", "device", "name")
BUILD_KEYS = ("type", "tags", "id", "version.incremental")

PRODUCT_RE = re.compile(r"^(ro\.product(?:\.[a-z_0-9]+)?\.)(%s)=" % "|".join(PRODUCT_KEYS))
BUILD_RE = re.compile(r"^(ro\.(?:[a-z_0-9]+\.)?build\.)(%s)=" % "|".join(k.replace(".", r"\.") for k in BUILD_KEYS))
FINGERPRINT_RE = re.compile(r"^(ro\.(?:[a-z_0-9]+\.)?build\.fingerprint)=")
DESCRIPTION_RE = re.compile(r"^(ro\.build\.(?:description|display\.id|flavor|product))=")


def patch_file(path, spec):
    product = spec["product"]
    build = spec["build"]
    out, changed = [], 0
    with open(path, encoding="utf-8", errors="replace") as handle:
        for raw in handle:
            line = raw.rstrip("\n")
            match = PRODUCT_RE.match(line)
            if match:
                out.append(f"{match.group(1)}{match.group(2)}={product[match.group(2)]}")
                changed += 1
                continue
            match = BUILD_RE.match(line)
            if match and match.group(2) in build:
                out.append(f"{match.group(1)}{match.group(2)}={build[match.group(2)]}")
                changed += 1
                continue
            match = FINGERPRINT_RE.match(line)
            if match:
                out.append(f"{match.group(1)}={spec['fingerprint']}")
                changed += 1
                continue
            match = DESCRIPTION_RE.match(line)
            if match:
                key = match.group(1)
                if key.endswith("product"):
                    value = product["device"]
                elif key.endswith("flavor"):
                    value = spec["flavor"]
                else:
                    value = spec["description"]
                out.append(f"{key}={value}")
                changed += 1
                continue
            out.append(line)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(out) + "\n")
    return changed


def main():
    if len(sys.argv) != 3:
        sys.exit("usage: patch-identity-props.py <props-dir> <identity.json>")
    props_dir, identity_path = sys.argv[1], sys.argv[2]
    spec = json.load(open(identity_path, encoding="utf-8"))
    for key in ("product", "build", "fingerprint", "description", "flavor", "label"):
        if key not in spec:
            sys.exit(f"identity spec missing '{key}'")
    for key in PRODUCT_KEYS:
        if key not in spec["product"]:
            sys.exit(f"identity spec product missing '{key}'")

    total = 0
    for name in sorted(os.listdir(props_dir)):
        path = os.path.join(props_dir, name)
        if not os.path.isfile(path):
            continue
        changed = patch_file(path, spec)
        print(f"  {name}: {changed} lines rewritten")
        total += changed
    if total == 0:
        sys.exit("no identity properties were rewritten - wrong files?")
    print(f"PROPS_REWRITTEN={total}")


if __name__ == "__main__":
    main()
