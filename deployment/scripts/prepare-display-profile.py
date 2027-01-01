#!/usr/bin/env python3
# Managed by miroli-core (MC-003J5C)
"""Prepare the Miroli Display Chromium profile: disable Translate.

Chromium 156 on the Pi still showed the Translate popup with LANG
en_GB.UTF-8 despite `--disable-features=Translate`; setting
`translate.enabled=false` in the profile's Default/Preferences is the
experimentally confirmed fix (MC-003J5C-R1, decision D16). This helper
runs before the Display Chromium starts (display-start.sh) and from
install-display.sh; it is idempotent and changes only that one key.

Safety contract:
- works for a missing profile, a missing Preferences file, and an
  existing profile; all other Preferences keys are preserved;
- no write at all when the value is already correct;
- atomic replacement (temp file in the same directory + rename),
  preserving the existing file's mode and ownership;
- refuses (exit 1, nothing changed) on: unexpected symlinks at the
  profile/Default/Preferences components, a non-regular Preferences
  file, corrupt JSON (never overwritten), an unexpected JSON shape;
- refuses with exit 2 when the profile is in use by a running
  Chromium (SingletonLock naming a live pid), so a live profile is
  never rewritten underneath its owner; a stale lock (dead pid) is
  left for Chromium itself to supersede and does not block;
- diagnostic messages go to stderr prefixed with the program name.

Usage: prepare-display-profile.py <profileDir>
Exit codes: 0 = prepared/already correct, 1 = refused (see stderr),
2 = profile in use by a running Chromium.
"""
import json
import os
import stat
import sys
import tempfile

PROG = "miroli-display-profile"


def refuse(message):
    print(f"{PROG}: {message}", file=sys.stderr)
    return 1


def refuse_symlink(path, what):
    return refuse(f"refusing unexpected symlink at {what}: {path}")


def pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def check_not_in_use(profile_dir):
    """None if the profile is free, else an exit code to return."""
    lock = os.path.join(profile_dir, "SingletonLock")
    if not os.path.lexists(lock):
        return None
    if not os.path.islink(lock):
        print(f"{PROG}: refusing: unexpected non-symlink SingletonLock: {lock}", file=sys.stderr)
        return 1
    try:
        target = os.readlink(lock)
    except OSError as exc:
        print(f"{PROG}: refusing: cannot read SingletonLock {lock}: {exc}", file=sys.stderr)
        return 1
    # Chromium names the lock "<hostname>-<pid>".
    pid_text = target.rsplit("-", 1)[-1]
    if not pid_text.isdigit():
        print(
            f"{PROG}: refusing: cannot parse owner pid from SingletonLock target {target!r}",
            file=sys.stderr,
        )
        return 1
    pid = int(pid_text)
    if pid_alive(pid):
        print(
            f"{PROG}: profile is in use by running Chromium pid {pid}; "
            "not modifying a running profile (it will be prepared before the next start)",
            file=sys.stderr,
        )
        return 2
    return None


def atomic_write(path, data_bytes, mode, uid=None, gid=None):
    """Write via a same-directory temp file + rename; never partial."""
    directory = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(prefix=".Preferences.", suffix=".tmp", dir=directory)
    try:
        os.fchmod(fd, mode)
        if uid is not None and getattr(os, "geteuid", lambda: -1)() == 0:
            os.fchown(fd, uid, gid if gid is not None else -1)
        with os.fdopen(fd, "wb") as fh:
            fh.write(data_bytes)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        tmp = None
        # Best-effort directory durability (some platforms cannot fsync dirs).
        try:
            dir_fd = os.open(directory, os.O_RDONLY)
        except OSError:
            dir_fd = -1
        if dir_fd >= 0:
            try:
                os.fsync(dir_fd)
            except OSError:
                pass
            finally:
                os.close(dir_fd)
    finally:
        if tmp is not None:
            try:
                os.unlink(tmp)
            except OSError:
                pass


def prepare(profile_dir):
    profile_dir = os.path.normpath(profile_dir)
    if os.path.islink(profile_dir):
        return refuse_symlink(profile_dir, "profile directory")
    if os.path.lexists(profile_dir) and not os.path.isdir(profile_dir):
        return refuse(f"profile path is not a directory: {profile_dir}")

    busy = check_not_in_use(profile_dir)
    if busy is not None:
        return busy

    default_dir = os.path.join(profile_dir, "Default")
    if os.path.islink(default_dir):
        return refuse_symlink(default_dir, "profile Default directory")
    if os.path.lexists(default_dir) and not os.path.isdir(default_dir):
        return refuse(f"profile Default path is not a directory: {default_dir}")

    prefs_path = os.path.join(default_dir, "Preferences")
    if os.path.islink(prefs_path):
        return refuse_symlink(prefs_path, "Preferences file")

    if not os.path.lexists(prefs_path):
        # New profile: create a minimal Preferences holding only the
        # one key we manage; Chromium fills in its defaults around it.
        os.makedirs(default_dir, exist_ok=True)
        payload = {"translate": {"enabled": False}}
        atomic_write(
            prefs_path,
            (json.dumps(payload, indent=2) + "\n").encode("utf-8"),
            0o600,
        )
        print(f"{PROG}: created {prefs_path} with translate disabled")
        return 0

    info = os.lstat(prefs_path)
    if not stat.S_ISREG(info.st_mode):
        return refuse(f"Preferences is not a regular file: {prefs_path}")
    try:
        with open(prefs_path, "rb") as fh:
            raw = fh.read()
    except OSError as exc:
        return refuse(f"cannot read Preferences {prefs_path}: {exc}")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        return refuse(
            f"Preferences is not valid JSON ({exc}); refusing to overwrite a corrupt profile"
        )
    if not isinstance(data, dict):
        return refuse("Preferences root is not a JSON object; refusing unexpected structure")
    translate = data.get("translate")
    if translate is not None and not isinstance(translate, dict):
        return refuse("Preferences translate value is not an object; refusing unexpected structure")
    if isinstance(translate, dict) and "enabled" in translate:
        if translate["enabled"] is False:
            print(f"{PROG}: translate already disabled in {prefs_path}; no change")
            return 0
        if translate["enabled"] is not True:
            return refuse(
                "Preferences translate.enabled has an unexpected non-boolean value; refusing"
            )
    if translate is None:
        data["translate"] = {"enabled": False}
    else:
        translate["enabled"] = False
    try:
        atomic_write(
            prefs_path,
            (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
            stat.S_IMODE(info.st_mode),
            uid=info.st_uid,
            gid=info.st_gid,
        )
    except OSError as exc:
        return refuse(f"cannot write Preferences {prefs_path}: {exc}")
    print(f"{PROG}: disabled translate in {prefs_path}")
    return 0


def main(argv):
    if len(argv) != 2:
        print(f"usage: {PROG} <profileDir>", file=sys.stderr)
        return 1
    try:
        return prepare(argv[1])
    except OSError as exc:
        return refuse(f"cannot prepare profile {argv[1]}: {exc}")


if __name__ == "__main__":
    sys.exit(main(sys.argv))
