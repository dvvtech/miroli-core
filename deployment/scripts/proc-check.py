#!/usr/bin/env python3
"""Exact /proc process identity checks for the installers (R2-F2/F5).

Substring matching over a space-joined argv is not identity. These
checks preserve argument boundaries from /proc/<pid>/cmdline and
verify UID, executable, working directory and the exact entry-point
argument. Subcommands:

  backend <pid> <entry> <pilotDir> <expectedUid>           -> match|no
  backend-scan <entry> <pilotDir> <expectedUid>             -> matching pids
  chromium-scan <profileDir> <expectedUid>                  -> "main <pid>" / "child <pid>" lines
  main <pid> <coreRoot> <expectedUid>                       -> ok <sha> | fail <reason>
"""
import os
import re
import sys


def tokens_of(pid):
    with open(f"/proc/{pid}/cmdline", "rb") as fh:
        raw = fh.read().split(b"\0")
    return [part.decode(errors="surrogateescape") for part in raw if part]


def uid_of(pid):
    return os.stat(f"/proc/{pid}").st_uid


def exe_base(pid):
    return os.path.basename(os.readlink(f"/proc/{pid}/exe"))


def cwd_of(pid):
    return os.path.realpath(os.readlink(f"/proc/{pid}/cwd"))


def entry_token(tokens):
    """First non-flag token after argv[0] (node's script argument)."""
    after_flags = False
    for tok in tokens[1:]:
        if not after_flags and tok == "--":
            after_flags = True
            continue
        if not after_flags and tok.startswith("-") and tok != "-":
            continue
        return tok
    return None


def resolve_token(tok, cwd):
    if not os.path.isabs(tok):
        tok = os.path.join(cwd, tok)
    return os.path.realpath(tok)


def backend_match(pid, entry_canon, pilot_dir, expected_uid):
    try:
        tokens = tokens_of(pid)
        if not tokens or exe_base(pid) != "node":
            return False
        if uid_of(pid) != expected_uid:
            return False
        pilot_real = os.path.realpath(pilot_dir)
        cwd = cwd_of(pid)
        if cwd != pilot_real and not cwd.startswith(pilot_real + os.sep):
            return False
        entry = entry_token(tokens)
        if entry is None:
            return False
        return resolve_token(entry, cwd) == entry_canon
    except (FileNotFoundError, PermissionError, ProcessLookupError):
        return False


def backend_scan(entry_canon, pilot_dir, expected_uid):
    result = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        if backend_match(int(name), entry_canon, pilot_dir, expected_uid):
            result.append(int(name))
    return sorted(result)


def chromium_classify(tokens, exe_name, uid, expected_uid, profile):
    """Return 'main', 'child' or None for a fabricated/real argv."""
    if exe_name not in ("chromium", "chrome") and not exe_name.startswith("chromium"):
        return None
    if uid != expected_uid:
        return None
    profile_ok = False
    for idx, tok in enumerate(tokens):
        if tok == f"--user-data-dir={profile}":
            profile_ok = True
        elif tok == "--user-data-dir" and idx + 1 < len(tokens) and tokens[idx + 1] == profile:
            profile_ok = True
    if not profile_ok:
        return None
    if any(tok.startswith("--type=") for tok in tokens):
        return "child"
    return "main"


def chromium_scan(profile, expected_uid):
    result = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        pid = int(name)
        try:
            kind = chromium_classify(tokens_of(pid), exe_base(pid), uid_of(pid), expected_uid, profile)
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
        if kind:
            result.append((kind, pid))
    return result


def proc_start_epoch(pid):
    with open(f"/proc/{pid}/stat", encoding="utf-8") as fh:
        stat = fh.read()
    # comm is parenthesised and may contain spaces; fields after it:
    fields = stat[stat.rfind(")") + 2 :].split()
    start_ticks = int(fields[19])  # field 22 overall
    btime = 0
    with open("/proc/stat", encoding="utf-8") as fh:
        for line in fh:
            if line.startswith("btime "):
                btime = int(line.split()[1])
                break
    return btime + start_ticks / os.sysconf("SC_CLK_TCK")


def read_current_sha(core_root):
    """<core>/current -> releases/<sha> (relative or absolute in-layout)."""
    current = os.path.join(core_root, "current")
    if not os.path.lexists(current):
        return None
    if not os.path.islink(current):
        raise ValueError("current exists but is not a symlink")
    target = os.readlink(current).replace("\\", "/")
    match = re.fullmatch(r"releases/([0-9a-fA-F]{40})", target)
    if match:
        return match.group(1).lower()
    match = re.fullmatch(r"(.+)/releases/([0-9a-fA-F]{40})", target)
    if match and os.path.realpath(match.group(1)) == os.path.realpath(core_root):
        return match.group(2).lower()
    raise ValueError(f"current symlink has an unexpected target: {target}")


def main_process_check(pid, core_root, expected_uid):
    """Return (ok, sha_or_reason). Shared by verify.sh and tests."""
    try:
        tokens = tokens_of(pid)
        if not tokens:
            return False, "process has no argv"
        if exe_base(pid) != "node":
            return False, "executable is not node"
        if uid_of(pid) != expected_uid:
            return False, "process UID is not the service user"
        entry = entry_token(tokens)
        if entry is None:
            return False, "no entry-point argument"
        try:
            current_sha = read_current_sha(core_root)
        except ValueError as exc:
            return False, str(exc)
        if current_sha is None:
            return False, "no current release"
        current_link = os.path.join(core_root, "current")
        expected_entry = os.path.realpath(
            os.path.join(current_link, "apps/server/dist/index.js")
        )
        cwd = cwd_of(pid)
        if cwd != os.path.realpath(current_link):
            return False, "working directory is not the current release"
        resolved = resolve_token(entry, cwd)
        if resolved != expected_entry:
            return False, "entry point is not the current release entry point"
        # Launched through the `current` name: after a later switch the
        # path resolves to the NEW release, so path equality alone
        # would lie. The symlink's own mtime vs the process start time
        # exposes a switch that happened after this process started.
        entry_parts = os.path.normpath(entry).split(os.sep)
        core_real = os.path.realpath(core_root)
        through_current = False
        if os.path.isabs(entry):
            rel = os.path.relpath(os.path.normpath(entry), core_real)
            parts = rel.split(os.sep)
            through_current = len(parts) > 1 and parts[0] == "current"
        else:
            through_current = "current" in entry_parts
        if through_current:
            switched_at = os.lstat(current_link).st_mtime
            if switched_at > proc_start_epoch(pid):
                return False, "current was switched after this process started (stale process)"
        return True, current_sha
    except (FileNotFoundError, PermissionError, ProcessLookupError) as exc:
        return False, f"process unavailable: {exc}"
    except OSError as exc:
        return False, f"process check failed: {exc}"


def main(argv):
    if not argv:
        print("usage: proc-check.py <backend|backend-scan|chromium-scan|main> ...", file=sys.stderr)
        return 2
    cmd, args = argv[0], argv[1:]
    if cmd == "backend":
        pid, entry, pilot_dir, uid = int(args[0]), args[1], args[2], int(args[3])
        print("match" if backend_match(pid, os.path.realpath(entry), pilot_dir, uid) else "no")
        return 0
    if cmd == "backend-scan":
        entry, pilot_dir, uid = args[0], args[1], int(args[2])
        print(" ".join(str(p) for p in backend_scan(os.path.realpath(entry), pilot_dir, uid)))
        return 0
    if cmd == "chromium-scan":
        profile, uid = args[0], int(args[1])
        for kind, pid in chromium_scan(profile, uid):
            print(f"{kind} {pid}")
        return 0
    if cmd == "main":
        pid, core_root, uid = int(args[0]), args[1], int(args[2])
        ok, value = main_process_check(pid, core_root, uid)
        if ok:
            print(f"ok {value}")
            return 0
        print(f"fail {value}")
        return 1
    print(f"unknown command {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
