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
  display <pid> <expectedUid> <unitControlGroup>            -> ok | waiting <reason> | fail <reason>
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


def display_state(tokens, exe_name, uid, expected_uid, pid, proc_cgroup, unit_cgroup):
    """Identity of the PERMANENT Display instance (D17).

    systemd is the authority here, not argv: the real Chromium main
    process rewrites its cmdline into a single space-joined token
    (one NUL at the end), so exact-argv matching sees nothing, and
    splitting that string on spaces would be substring guessing.
    The permanent instance is instead identified by: systemd's
    MainPID for miroli-display.service, the expected session UID,
    a chromium executable, and cgroup membership — either the unit
    cgroup itself or Chromium's own app scope for exactly this pid
    (`app-org.chromium.Chromium-<pid>.scope` beside the unit cgroup,
    where the main process sits while its children stay in the unit
    cgroup). A launcher (sh / display-start.sh) as MainPID means the
    service is still waiting for Wayland/Backend: reported as
    "waiting", never as a ready Display. Returns (state, reason)
    with state in {"ok", "waiting", "fail"}; fabricated values are
    accepted so tests need no real Chromium.
    """
    if pid <= 0:
        return "fail", "no main PID reported by systemd"
    if uid != expected_uid:
        return "fail", "MainPID UID is not the display user"
    first = tokens[0] if tokens else ""
    if exe_name in ("sh", "bash", "dash", "ash") or first.endswith("display-start.sh"):
        return "waiting", "main process is the display-start launcher (waiting for Wayland/Backend)"
    if exe_name not in ("chromium", "chrome") and not exe_name.startswith("chromium"):
        return "fail", f"MainPID executable is not Chromium ({exe_name or 'unknown'})"
    if any(isinstance(tok, str) and tok.startswith("--type=") for tok in tokens):
        return "fail", "MainPID is a Chromium child process (--type), not the main instance"
    if not unit_cgroup:
        return "fail", "unit ControlGroup unknown"
    if proc_cgroup == unit_cgroup:
        return "ok", "chromium main process in the unit cgroup"
    expected_scope = f"app-org.chromium.Chromium-{pid}.scope"
    if (
        proc_cgroup
        and os.path.dirname(proc_cgroup) == os.path.dirname(unit_cgroup)
        and os.path.basename(proc_cgroup) == expected_scope
    ):
        return "ok", "chromium main process in its app scope beside the unit cgroup"
    return "fail", "MainPID is not in the miroli-display unit cgroup (or its chromium app scope)"


def cgroup_of(pid):
    with open(f"/proc/{pid}/cgroup", encoding="utf-8", errors="surrogateescape") as fh:
        for line in fh:
            line = line.strip()
            if line.startswith("0::"):
                return line[3:]
            parts = line.split(":", 2)
            if len(parts) == 3 and parts[2]:
                return parts[2]
    return ""


def proc_start_epoch(pid):
    # procfs stamps the per-pid directory with the process start time
    # on the same realtime clock as the symlink's mtime. (Computing it
    # from btime + start ticks is unreliable in containerised kernels
    # whose /proc/stat btime does not match the pid namespace.)
    return os.stat(f"/proc/{pid}").st_mtime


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
        print("usage: proc-check.py <backend|backend-scan|chromium-scan|main|display> ...", file=sys.stderr)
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
    if cmd == "display":
        pid, uid, unit_cg = int(args[0]), int(args[1]), args[2]
        try:
            state, reason = display_state(
                tokens_of(pid), exe_base(pid), uid_of(pid), uid, pid, cgroup_of(pid), unit_cg
            )
        except (FileNotFoundError, PermissionError, ProcessLookupError, OSError) as exc:
            print(f"fail process unavailable: {exc}")
            return 1
        print("ok" if state == "ok" else f"{state} {reason}")
        return 0 if state == "ok" else 1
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
