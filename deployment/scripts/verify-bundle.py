#!/usr/bin/env python3
"""Bundle integrity check that runs BEFORE any bundle code is executed (F9).

Stdlib only. Verifies the release.json manifest (sha256 per file,
required paths, no symlinks, no local state) and prints
``ok <sha> <version>``. This proves integrity against the manifest,
NOT trusted provenance: pin the expected sha with
MIROLI_EXPECTED_RELEASE_SHA (or --expected-sha) on first install.
"""
import hashlib
import json
import os
import sys

REQUIRED = [
    "package.json",
    "package-lock.json",
    "apps/server/dist/index.js",
    "apps/server/dist/deployment/deployCli.js",
    "apps/display/dist/index.html",
    "apps/control-panel/dist/index.html",
    "packages/shared/dist/index.js",
]
FORBIDDEN_BASENAMES = {"access.json", "miroli.json", "miroli.json.bak"}


def fail(message):
    print(f"error: {message}", file=sys.stderr)
    sys.exit(1)


def safe_rel(path):
    parts = path.split("/")
    return (
        path
        and not path.startswith("/")
        and "\\" not in path
        and all(p not in ("", ".", "..") for p in parts)
    )


def main(argv):
    installed = False
    expected = os.environ.get("MIROLI_EXPECTED_RELEASE_SHA", "")
    args = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--installed":
            installed = True
        elif arg == "--expected-sha":
            i += 1
            if i >= len(argv):
                fail("--expected-sha needs a value")
            expected = argv[i]
        elif arg.startswith("--"):
            fail(f"unknown flag {arg}")
        else:
            args.append(arg)
        i += 1
    if len(args) != 1:
        fail("usage: verify-bundle.py [--installed] [--expected-sha <sha>] <bundle-dir>")
    root = args[0]

    manifest_path = os.path.join(root, "release.json")
    if not os.path.isfile(manifest_path) or os.path.islink(manifest_path):
        fail(f"missing release.json in {root}")
    try:
        with open(manifest_path, encoding="utf-8") as fh:
            manifest = json.load(fh)
    except Exception as exc:  # noqa: BLE001 - report as bundle refusal
        fail(f"unreadable release.json: {exc}")
    sha = str(manifest.get("sha", ""))
    if len(sha) != 40 or any(c not in "0123456789abcdefABCDEF" for c in sha):
        fail("release manifest has an invalid sha")
    if expected and sha.lower() != expected.lower():
        fail(f"release sha {sha} does not match expected {expected}")
    files = manifest.get("files")
    if not isinstance(files, dict) or not files:
        fail("release manifest has no file table")
    for rel in REQUIRED:
        if not os.path.exists(os.path.join(root, rel)):
            fail(f"release is missing {rel}")

    root_real = os.path.realpath(root)
    present = []
    for dirpath, dirnames, filenames in os.walk(root):
        # Installed mode: validate dependency symlinks, then never
        # descend through them (os.walk lists them in dirnames).
        for name in list(dirnames):
            full = os.path.join(dirpath, name)
            if not os.path.islink(full):
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            if installed and "node_modules" in rel.split("/"):
                target = os.path.realpath(full)
                if not os.path.exists(full):
                    fail(f"installed dependency link is broken: {rel}")
                if target != root_real and not target.startswith(root_real + os.sep):
                    fail(f"installed dependency link escapes the release: {rel}")
                continue
            fail(f"release must not contain symlinks: {rel}")
        if installed:
            dirnames[:] = [
                name for name in dirnames if not os.path.islink(os.path.join(dirpath, name))
            ]
        for name in list(dirnames) + list(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            if os.path.islink(full):
                # Two policies (R2-F1, mirror of packageRelease.ts):
                # shipped bundles have no symlinks; installed releases
                # may have npm's own links inside node_modules only
                # when their real target stays inside the release.
                if installed and "node_modules" in rel.split("/"):
                    target = os.path.realpath(full)
                    if not os.path.exists(full):
                        fail(f"installed dependency link is broken: {rel}")
                    if target != root_real and not target.startswith(root_real + os.sep):
                        fail(f"installed dependency link escapes the release: {rel}")
                    continue
                fail(f"release must not contain symlinks: {rel}")
            parts = rel.split("/")
            if installed and "node_modules" in parts:
                continue
            if ".git" in parts:
                fail(f"release must not contain .git: {rel}")
            if not installed and "node_modules" in parts:
                fail(f"workstation node_modules must not ship: {rel}")
            if parts[0] == "data":
                fail(f"release must not contain local data: {rel}")
            if parts[-1] in FORBIDDEN_BASENAMES:
                fail(f"release must not contain local state: {rel}")
            if "test" in parts or "tests" in parts or rel.endswith((".test.js", ".test.mjs")):
                fail(f"release must not contain tests: {rel}")
            if rel.endswith(".ts") and not rel.endswith(".d.ts"):
                fail(f"release must not contain TypeScript sources: {rel}")
        present.extend(
            os.path.relpath(os.path.join(dirpath, name), root).replace(os.sep, "/")
            for name in filenames
        )

    for rel, expected_hash in files.items():
        if not safe_rel(rel) or rel == "release.json" or "node_modules" in rel.split("/"):
            fail(f"unsafe path in manifest: {rel}")
        full = os.path.join(root, rel)
        if not os.path.isfile(full):
            fail(f"manifest lists a missing file: {rel}")
        digest = hashlib.sha256()
        with open(full, "rb") as fh:
            for chunk in iter(lambda: fh.read(65536), b""):
                digest.update(chunk)
        if digest.hexdigest() != expected_hash:
            fail(f"release file integrity mismatch: {rel}")
    for rel in present:
        if rel == "release.json":
            continue
        if "node_modules" in rel.split("/"):
            continue
        if rel not in files:
            fail(f"release file not in manifest: {rel}")
    print(f"ok {sha.lower()} {manifest.get('version', '')}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
