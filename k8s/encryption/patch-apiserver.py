#!/usr/bin/env python3
"""Idempotently patch the kube-apiserver static manifest to enable etcd
encryption-at-rest. Run INSIDE the control-plane node (kubelet then restarts the
static pod). Adds:

  * --encryption-provider-config flag
  * a read-only hostPath mount of /etc/kubernetes/enc
  * the matching volume

Line-based and indentation-aware (no YAML lib needed); a no-op if already patched.
"""
import sys

MANIFEST = "/etc/kubernetes/manifests/kube-apiserver.yaml"
CONFIG_PATH = "/etc/kubernetes/enc/encryption-config.yaml"
FLAG = f"    - --encryption-provider-config={CONFIG_PATH}"

MOUNT = [
    "    - mountPath: /etc/kubernetes/enc",
    "      name: enc",
    "      readOnly: true",
]
VOLUME = [
    "  - hostPath:",
    "      path: /etc/kubernetes/enc",
    "      type: DirectoryOrCreate",
    "    name: enc",
]

with open(MANIFEST) as fh:
    text = fh.read()

if "encryption-provider-config" in text:
    print("already patched; nothing to do")
    sys.exit(0)

lines = text.splitlines()
out = []
inserted_flag = inserted_mount = inserted_volume = False
for line in lines:
    out.append(line)
    stripped = line.strip()
    if not inserted_flag and stripped == "- kube-apiserver":
        out.append(FLAG)
        inserted_flag = True
    elif not inserted_mount and stripped == "volumeMounts:":
        out.extend(MOUNT)
        inserted_mount = True
    elif not inserted_volume and stripped == "volumes:":
        out.extend(VOLUME)
        inserted_volume = True

if not (inserted_flag and inserted_mount and inserted_volume):
    print(
        f"ERROR: anchors missing (flag={inserted_flag} mount={inserted_mount} "
        f"volume={inserted_volume}); manifest left unchanged",
        file=sys.stderr,
    )
    sys.exit(1)

with open(MANIFEST, "w") as fh:
    fh.write("\n".join(out) + "\n")
print("patched kube-apiserver manifest")
