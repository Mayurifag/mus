#!/usr/bin/env python3
"""Import missing tracks from OpenCloud without removing tracks from Music."""

import argparse
import fcntl
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from collections import Counter
from datetime import datetime
from hashlib import file_digest, sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit

STATE_DIR = Path.home() / "Library/Application Support/mus-music-sync"
AUDIO = {".aac", ".aif", ".aiff", ".m4a", ".mp3", ".wav"}
UNSUPPORTED = {".flac", ".ogg", ".opus"}

READ_CATALOG = """
ObjC.import('iTunesLibrary');
const library = $.ITLibrary.libraryWithAPIVersionError('1.0', Ref());
if (!library || library.isNil()) throw Error('Cannot read Music library');
const items = library.allMediaItems;
const paths = [];
for (let i = 0; i < Number(items.count); i++) {
  const item = items.objectAtIndex(i);
  const location = item.location;
  if (!location || location.isNil()) throw Error('Music contains a nonlocal track');
  paths.push(ObjC.unwrap(location.path));
}
JSON.stringify(paths);
"""

ADD_TRACKS = """
on run argv
  set incoming to {}
  repeat with filename in argv
    set end of incoming to POSIX file (contents of filename) as alias
  end repeat
  tell application "Music"
    add incoming to first library playlist
  end tell
  return ""
end run
"""


def run(*args, script=None, timeout=15):
    result = subprocess.run(
        args, input=script, text=True, capture_output=True, check=False, timeout=timeout
    )
    if result.returncode:
        raise RuntimeError(
            result.stderr.strip() or f"{args[0]} returned {result.returncode}"
        )
    return result.stdout.strip()


def check_library(library):
    url = run("/usr/bin/defaults", "read", "com.apple.Music", "library-url")
    if not library.is_dir() or Path(unquote(urlsplit(url).path)).resolve() != library:
        raise RuntimeError(
            "The expected Music library is not selected; no changes made"
        )


def fingerprint(path, previous=None):
    before = signature(path.stat())
    if previous and previous["signature"] == before:
        return previous
    with path.open("rb") as stream:
        digest = file_digest(stream, "sha256").hexdigest()
        opened = signature(os.fstat(stream.fileno()))
    if before != opened or before != signature(path.stat()):
        raise RuntimeError("A music file is still changing; retrying next run")
    return {"signature": before, "digest": digest}


def signature(stat):
    return [
        stat.st_dev,
        stat.st_ino,
        stat.st_birthtime,
        stat.st_size,
        stat.st_mtime_ns,
        stat.st_ctime_ns,
    ]


def scan(previous, source, volume):
    if (
        not source.is_dir()
        or not volume.is_mount()
        or not source.is_relative_to(volume)
    ):
        raise RuntimeError("The OpenCloud music volume is not mounted")
    current = {}
    unsupported = 0
    for root, _, filenames in os.walk(source, onerror=raise_error):
        for name in filenames:
            path = Path(root) / name
            if path.is_symlink():
                continue
            ext = path.suffix.lower()
            if ext in UNSUPPORTED:
                unsupported += 1
            if ext in AUDIO:
                relative = str(path.relative_to(source))
                current[relative] = fingerprint(path, previous.get(relative))
    if not current:
        raise RuntimeError("The OpenCloud music folder is empty; no changes made")
    return current, unsupported


def raise_error(error):
    raise error


def catalog(cache, args):
    check_library(args.library)
    tracks = []
    for location in json.loads(
        run("/usr/bin/osascript", "-l", "JavaScript", script=READ_CATALOG)
    ):
        path = Path(location).resolve(strict=True)
        if not any(path.is_relative_to(root) for root in args.media):
            raise RuntimeError(
                f"Music contains a file outside the expected Media folders: {path}"
            )
        tracks.append({"path": str(path), **fingerprint(path, cache.get(str(path)))})
    return tracks


def counts(entries):
    return Counter(entry["digest"] for entry in entries)


def media_cache(tracks):
    return {track["path"]: track for track in tracks}


def save_state(path, scope, source, tracks):
    state = {
        "scope": scope,
        "source": source,
        "media": media_cache(tracks),
    }
    pending = path.with_suffix(".tmp")
    pending.write_text(json.dumps(state), encoding="utf-8")
    pending.replace(path)


def import_directories(tracks, root):
    depth = len(root.parts) + 1
    return {
        Path(*path.parts[:depth])
        for track in tracks
        if len((path := Path(track["path"])).parts) > depth
    }


def referenced_imports(tracks, root):
    return {directory_id(path) for path in import_directories(tracks, root)}


def directory_id(path):
    stat = path.stat()
    return stat.st_dev, stat.st_ino


def expired_imports(root):
    # If a prior AppleScript timed out, leave its inputs intact until Music
    # has had time to settle and we can read its catalog again.
    cutoff = time.time() - 600
    return {
        stage
        for stage in root.glob("run-*")
        if stage.is_dir() and not stage.is_symlink() and stage.stat().st_mtime < cutoff
    }


def clean_imports(tracks, root):
    referenced = referenced_imports(tracks, root)
    for stage in expired_imports(root):
        if directory_id(stage) not in referenced:
            shutil.rmtree(stage)


def import_tracks(incoming, tracks, desired, root, args):
    root.parent.mkdir(mode=0o700, exist_ok=True)
    root.mkdir(mode=0o700, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix="run-", dir=root))
    indexed = tracks
    try:
        copies = []
        for number, (name, digest) in enumerate(incoming):
            target = staging / str(number) / Path(name).name
            target.parent.mkdir()
            shutil.copyfile(args.source / name, target)
            if fingerprint(target)["digest"] != digest:
                raise RuntimeError("An OpenCloud file changed during import")
            copies.append(str(target))
        for start in range(0, len(copies), 50):
            check_library(args.library)
            indexed = None
            run(
                "/usr/bin/osascript",
                "-",
                *copies[start : start + 50],
                script=ADD_TRACKS,
                timeout=180,
            )
        refreshed = catalog(media_cache(tracks), args)
        if desired - counts(refreshed):
            raise RuntimeError("Music has not indexed every import; retrying next run")
        indexed = refreshed
        return indexed
    finally:
        # Music may reference these files instead of copying them. If the
        # catalog is unavailable, leave them for the next verified scan.
        if indexed is None:
            os.utime(staging)
        elif directory_id(staging) not in referenced_imports(indexed, root):
            shutil.rmtree(staging)


def status(message, preview=False):
    print(message, flush=True)
    if not preview:
        stamp = datetime.now().astimezone().isoformat(timespec="seconds")
        (STATE_DIR / "last-run.txt").write_text(
            f"{stamp} {message}\n", encoding="utf-8"
        )


def import_root(source, media, scope):
    parent = media / ".mus-sync-imports"
    root = parent / scope
    if parent.is_symlink() or root.is_symlink():
        raise RuntimeError("The Music import folder must not be a symlink")
    if any(source.samefile(path) for path in (media, *media.parents)) or (
        parent.exists()
        and any(parent.samefile(path) for path in (source, *source.parents))
    ):
        raise RuntimeError("The Music import folder overlaps the OpenCloud source")
    return root


def matches_legacy_state(state, current, tracks):
    media = state.get("media", {})
    catalog_paths = media_cache(tracks)
    return (
        bool(media)
        and all(
            path in catalog_paths and catalog_paths[path]["digest"] == entry["digest"]
            for path, entry in media.items()
        )
        and any(
            name in current and current[name]["digest"] == entry["digest"]
            for name, entry in state.get("source", {}).items()
        )
    )


def sync(args):
    identity = json.dumps([str(args.library), str(args.source)])
    scope = sha256(identity.encode()).hexdigest()
    root = import_root(args.source, args.media[0], scope)
    scoped_path = STATE_DIR / f"state-{scope}.json"
    state_path = scoped_path if scoped_path.exists() else STATE_DIR / "state.json"
    state = (
        json.loads(state_path.read_text(encoding="utf-8"))
        if state_path.exists()
        else {}
    )
    if state.get("scope", scope) != scope:
        state_path, state = scoped_path, {}
    previous = state.get("source", {})
    current, unsupported = scan(previous, args.source, args.volume)
    warning = f"; {unsupported} unsupported audio files skipped" if unsupported else ""
    if (
        state.get("scope") == scope
        and not args.preview
        and not args.force
        and previous == current
    ):
        expired = expired_imports(root)
        media = state.get("media", {})
        if expired and expired - import_directories(media.values(), root):
            tracks = catalog(media, args)
            clean_imports(tracks, root)
            save_state(state_path, scope, current, tracks)
        status(f"{len(current)} source tracks; no changes{warning}")
        return
    if not args.preview:
        check_library(args.library)
        run("/usr/bin/open", "-gj", "-a", "Music")
    tracks = catalog(state.get("media", {}), args)
    desired = counts(current.values())
    actual = counts(tracks)
    missing = desired - actual
    incoming = []
    for name, entry in sorted(current.items()):
        digest = entry["digest"]
        if missing[digest]:
            missing[digest] -= 1
            incoming.append((name, digest))
    excess = sum((actual - desired).values())
    summary = (
        f"{len(current)} source tracks, {len(tracks)} Music tracks; "
        f"{len(incoming)} to import, {excess} extra copies kept{warning}"
    )
    if args.preview:
        status(summary, preview=True)
        return
    if "scope" not in state and not matches_legacy_state(state, current, tracks):
        if actual != desired:
            raise RuntimeError(
                "Cannot initialize: the source and Music library do not match"
            )
        if state:
            state_path = scoped_path
    clean_imports(tracks, root)
    if incoming:
        tracks = import_tracks(incoming, tracks, desired, root, args)
    save_state(state_path, scope, current, tracks)
    status(summary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--volume", type=Path, required=True, help="source mount point")
    parser.add_argument("--source", type=Path, required=True, help="music folder")
    parser.add_argument(
        "--library", type=Path, required=True, help="Music library bundle"
    )
    parser.add_argument(
        "--media",
        type=Path,
        action="append",
        required=True,
        help="allowed Media folder; the first one holds temporary imports",
    )
    parser.add_argument(
        "--preview", action="store_true", help="show the plan without changing Music"
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="inspect Music even if the source is unchanged",
    )
    args = parser.parse_args()
    args.source = args.source.resolve()
    args.volume = args.volume.resolve()
    args.library = args.library.resolve()
    args.media = [path.resolve() for path in args.media]
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE_DIR / "lock").open("a", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        try:
            sync(args)
        except (OSError, RuntimeError, subprocess.TimeoutExpired, ValueError) as error:
            status(f"mus-music-sync: {error}", preview=args.preview)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
