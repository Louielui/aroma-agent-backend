"""Private recovery assets. Files restore only to a new isolated destination."""
import csv
import datetime
import hashlib
import io
import json
import os
import pathlib
import re
import subprocess
import sqlite3
import threading
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from itertools import islice
from typing import NamedTuple

DIRECTORIES = ("memory-outbox", "memory-capture", "memory-consolidation", "conversations", "local-brain")
FILES = ("company-access.json", "model-center-local.json", "memory-local-index/memory.sqlite")
MAX_BYTES = 512 * 1024 * 1024
MANIFEST_LIMITS = json.loads(pathlib.Path(__file__).with_name("backupManifestLimits.json").read_text(encoding="utf-8"))
MAX_MANIFEST_BYTES = MANIFEST_LIMITS["compact"]["bytes"]
MAX_MANIFEST_FILES = MANIFEST_LIMITS["compact"]["entries"]
LEGACY_MANIFEST_BYTES = MANIFEST_LIMITS["legacy"]["bytes"]
LEGACY_MANIFEST_FILES = MANIFEST_LIMITS["legacy"]["entries"]
ZERO_FILLED_TRACE = "zero_filled_trace"
TRACE_PATH = re.compile(r"local-brain/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json")


class RecoveryBundle(NamedTuple):
    directory: pathlib.Path
    manifest: dict
    proof: dict
    manifest_digest: str
    manifest_hash: str


class RecoveryIO:
    """Bound I/O concurrency; every file still completes its original checks."""
    def __init__(self, on_result=None):
        self.on_result = on_result

    def complete_one(self):
        result = self.pending.popleft().result()
        if self.on_result is not None:
            self.on_result(result)

    def __enter__(self):
        self.pool = ThreadPoolExecutor(max_workers=8)
        self.pending = deque()
        return self

    def submit(self, function, *args):
        if len(self.pending) >= 16:
            self.complete_one()
        self.pending.append(self.pool.submit(function, *args))

    def write(self, target, content):
        self.submit(write_new, target, content)

    def verify(self, target, digest, size=None, reason="recovery_hash_mismatch"):
        self.submit(verify_file, target, digest, size, reason)

    def __exit__(self, kind, value, trace):
        try:
            if kind is None:
                while self.pending:
                    self.complete_one()
        finally:
            self.pool.shutdown(wait=True, cancel_futures=True)


def verify_file(target, digest, size, reason):
    read_verified(target, digest, size, reason)


def read_verified(target, digest, size, reason):
    content = target.read_bytes()
    if (size is not None and len(content) != size) or hashlib.sha256(content).hexdigest() != digest:
        raise ValueError(reason)
    return content


def zero_filled_trace(relative, content):
    return TRACE_PATH.fullmatch(relative) is not None and bool(content) and content.count(0) == len(content)


def verify_zero_filled_trace(target, relative, digest, size):
    content = read_verified(target, digest, size, "recovery_hash_mismatch")
    if not zero_filled_trace(relative, content):
        raise ValueError("recovery_trace_marker_invalid")


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def encode_recovery_manifest(manifest):
    if len(manifest["files"]) > MAX_MANIFEST_FILES:
        raise ValueError("recovery_manifest_limit")

    def seal(value):
        encoded = encode(value).encode("utf-8")
        digest = hashlib.sha256(encoded).hexdigest()
        return b'{"manifest":' + encoded + b',"sha256":"' + digest.encode("ascii") + b'"}', digest

    if len(manifest["files"]) <= LEGACY_MANIFEST_FILES:
        content, digest = seal(manifest)
        if len(content) <= min(LEGACY_MANIFEST_BYTES, MAX_MANIFEST_BYTES):
            return content, digest
    # Format 2 keeps the same names, digests, byte sizes, and optional trace
    # marker while omitting the repeated property names from every file row.
    rows = []
    for item in manifest["files"]:
        row = [item["path"], item["sha256"], item["bytes"]]
        if "contentState" in item:
            row.append(item["contentState"])
        rows.append(row)
    content, digest = seal({**manifest, "format": 2, "files": rows})
    if len(content) > MAX_MANIFEST_BYTES:
        raise ValueError("recovery_manifest_limit")
    return content, digest


def manifest_file_entries(manifest):
    version = manifest.get("format")
    files = manifest.get("files")
    if type(version) is not int or version not in (1, 2) or not isinstance(files, list):
        raise ValueError("recovery_manifest_invalid")
    limit = min(LEGACY_MANIFEST_FILES, MAX_MANIFEST_FILES) if version == 1 else MAX_MANIFEST_FILES
    if len(files) > limit:
        raise ValueError("recovery_manifest_limit")
    if version == 1:
        return files
    entries = []
    for row in files:
        if not isinstance(row, list) or len(row) not in (3, 4) or (len(row) == 4 and row[3] != ZERO_FILLED_TRACE):
            raise ValueError("recovery_manifest_invalid")
        item = {"path": row[0], "sha256": row[1], "bytes": row[2]}
        if len(row) == 4:
            item["contentState"] = row[3]
        entries.append(item)
    return entries


def read_manifest_bytes(bundle):
    with (bundle / "manifest.json").open("rb") as handle:
        content = handle.read(MAX_MANIFEST_BYTES + 1)
    if len(content) > MAX_MANIFEST_BYTES:
        raise ValueError("recovery_manifest_limit")
    return content


def at():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def local_index_snapshot(source):
    # SQLite backup includes committed WAL frames in one consistent snapshot.
    # Never copy a live main file and its WAL at separate instants.
    p = pathlib.Path(source).resolve()
    with sqlite3.connect(p.as_uri() + "?mode=ro", uri=True, timeout=5) as original:
        with sqlite3.connect(":memory:") as snapshot:
            original.backup(snapshot)
            if snapshot.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("local_index_backup_invalid")
            content = snapshot.serialize()
            if len(content) > MAX_BYTES:
                raise ValueError("recovery_size_limit")
            return content


def private_directory(target):
    if target.exists():
        raise ValueError("destination_exists")
    target.mkdir(parents=True, mode=0o700)
    if os.name == "nt":
        flags = {"creationflags": subprocess.CREATE_NO_WINDOW}
        identity = subprocess.run(["whoami", "/user", "/fo", "csv", "/nh"], capture_output=True, text=True, check=True, **flags)
        sid = next(csv.reader(io.StringIO(identity.stdout)))[1].strip()
        if not re.fullmatch(r"S-1-[0-9-]+", sid):
            raise ValueError("backup_acl_unconfirmed")
        # New backup directories keep only this principal, LocalService, SYSTEM and administrators.
        args = ["icacls", str(target), "/inheritance:r"]
        for principal in dict.fromkeys((sid, "S-1-5-19", "S-1-5-18", "S-1-5-32-544")):
            args += ["/grant:r", "*" + principal + ":(OI)(CI)F"]
        subprocess.run(args, capture_output=True, check=True, **flags)


def write_new(target, content):
    descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(content)
        handle.flush()
        os.fsync(handle.fileno())


def asset_path(value):
    if not isinstance(value, str) or "\\" in value:
        raise ValueError("invalid_recovery_path")
    p = pathlib.PurePosixPath(value)
    if p.is_absolute() or any(part in (".", "..") for part in p.parts):
        raise ValueError("invalid_recovery_path")
    if str(p) in FILES or (len(p.parts) >= 2 and p.parts[0] in DIRECTORIES and p.suffix == ".json"):
        return p
    raise ValueError("invalid_recovery_path")


def recovery_inventory(data):
    paths = []
    components = {}
    for name in DIRECTORIES + FILES:
        source = data / name
        present = source.exists()
        components[name] = "captured" if present else "absent"
        if not present:
            continue
        remaining = MAX_MANIFEST_FILES - len(paths)
        candidates = source.rglob("*.json") if name in DIRECTORIES else (source,)
        batch = list(islice(candidates, remaining + 1))
        if len(batch) > remaining:
            raise ValueError("recovery_manifest_limit")
        paths.extend(sorted(batch))
    return paths, components


def stage_recovery(destination, data_root):
    target = pathlib.Path(destination).resolve()
    data = pathlib.Path(data_root).resolve()
    paths, components = recovery_inventory(data)
    private_directory(target)
    objects = target / "objects"
    objects.mkdir(mode=0o700)
    manifest = {"format": 1, "kind": "xiangxiang-memory-recovery", "startedAt": at(),
                "files": [], "components": components, "credentials": "excluded_reauthorize_on_new_machine",
                "hindsight": "derived_index_rebuild_from_canonical_scoped_records",
                "consistency": "file_assets_captured_before_repeatable_read_database_snapshot"}
    total = 0
    scheduled = set()
    lock = threading.Lock()

    def capture(file):
        nonlocal total
        # Parallelize the complete source operation, not merely destination
        # fsync. The ordered parent collector drains every future before the
        # database snapshot or a successful stage receipt can be returned.
        relative = file.relative_to(data).as_posix()
        asset_path(relative)
        if file.is_symlink() or file.resolve() != data.joinpath(*pathlib.PurePosixPath(relative).parts):
            raise ValueError("recovery_source_outside_scope")
        before = file.stat()
        sqlite_asset = relative == "memory-local-index/memory.sqlite"
        if not sqlite_asset:
            # Reserve aggregate bytes BEFORE reading in parallel. A rejected
            # capture is never reused; no reservation is refunded or retried.
            with lock:
                total += before.st_size
                if total > MAX_BYTES:
                    raise ValueError("recovery_size_limit")
        content = local_index_snapshot(file) if sqlite_asset else file.read_bytes()
        after = file.stat()
        if not sqlite_asset and ((before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns) or len(content) != before.st_size):
            raise ValueError("recovery_source_changed_retry")
        trace_marker = {}
        if not sqlite_asset:
            try:
                json.loads(content.decode("utf-8"))
            except json.JSONDecodeError:
                # Preserve the bytes of an interrupted telemetry file as
                # evidence. Its former JSON cannot be recovered from them.
                if not zero_filled_trace(relative, content):
                    raise
                trace_marker = {"contentState": ZERO_FILLED_TRACE}
        digest = hashlib.sha256(content).hexdigest()
        with lock:
            if sqlite_asset:
                total += len(content)
                if total > MAX_BYTES:
                    raise ValueError("recovery_size_limit")
            unique = digest not in scheduled
            scheduled.add(digest)
        if unique:
            write_new(objects / digest, content)
        return {"path": relative, "sha256": digest, "bytes": len(content), **trace_marker}

    with RecoveryIO(on_result=manifest["files"].append) as captures:
        for file in paths:
            captures.submit(capture, file)
    return {"directory": str(target), "manifest": manifest}


def finish_recovery(staged, snapshot_path):
    result, _ = finish_recovery_for_restore(staged, snapshot_path)
    return result


def finish_recovery_for_restore(staged, snapshot_path):
    bundle = seal_recovery(staged, snapshot_path)
    verify_archive_objects(bundle)
    return _verified_archive_receipt(bundle), bundle


def seal_recovery(staged, snapshot_path):
    target = pathlib.Path(staged["directory"])
    content = pathlib.Path(snapshot_path).read_bytes()
    envelope = json.loads(content.decode("utf-8"))
    snapshot = envelope.get("snapshot", {})
    if snapshot.get("format") != 1 or snapshot.get("database") != "xiangxiang_memory_core" or \
            hashlib.sha256(encode(snapshot).encode("utf-8")).hexdigest() != envelope.get("sha256"):
        raise ValueError("recovery_snapshot_invalid")
    write_new(target / "canonical.json", content)
    manifest = {**staged["manifest"], "completedAt": at(),
                "canonical": {"file": "canonical.json", "sha256": hashlib.sha256(content).hexdigest(),
                              "tables": {k: len(v) for k, v in snapshot["tables"].items()}}}
    sealed, manifest_hash = encode_recovery_manifest(manifest)
    write_new(target / "manifest.json", sealed)
    bundle = read_bundle_metadata(target)
    if bundle.manifest_digest != hashlib.sha256(sealed).hexdigest() or bundle.manifest_hash != manifest_hash:
        raise ValueError("recovery_manifest_invalid")
    return bundle


def read_bundle_metadata(target):
    manifest_bytes = read_manifest_bytes(target)
    sealed = json.loads(manifest_bytes.decode("utf-8"))
    manifest = sealed["manifest"]
    if manifest.get("format") == 1 and len(manifest_bytes) > LEGACY_MANIFEST_BYTES:
        raise ValueError("recovery_manifest_limit")
    if manifest.get("kind") != "xiangxiang-memory-recovery" or \
            hashlib.sha256(encode(manifest).encode("utf-8")).hexdigest() != sealed.get("sha256"):
        raise ValueError("recovery_manifest_invalid")
    entries = manifest_file_entries(manifest)
    if manifest["canonical"]["file"] != "canonical.json":
        raise ValueError("invalid_recovery_path")
    canonical = (target / "canonical.json").read_bytes()
    if hashlib.sha256(canonical).hexdigest() != manifest["canonical"]["sha256"]:
        raise ValueError("recovery_hash_mismatch")
    seen = set()
    zero_filled = 0
    total = 0
    for item in entries:
        asset_path(item["path"])
        if item["path"] in seen or not re.fullmatch(r"[0-9a-f]{64}", item["sha256"]):
            raise ValueError("invalid_recovery_path")
        if type(item["bytes"]) is not int or item["bytes"] < 0:
            raise ValueError("recovery_manifest_invalid")
        total += item["bytes"]
        if total > MAX_BYTES:
            raise ValueError("recovery_size_limit")
        seen.add(item["path"])
        if "contentState" in item:
            if item["contentState"] != ZERO_FILLED_TRACE or not TRACE_PATH.fullmatch(item["path"]):
                raise ValueError("recovery_trace_marker_invalid")
            zero_filled += 1
    proof = {"files": len(entries), "tables": manifest["canonical"]["tables"],
             "credentials": manifest["credentials"], "hindsight": manifest["hindsight"]}
    if zero_filled:
        proof["zeroFilledTraceFiles"] = zero_filled
    return RecoveryBundle(target, {**manifest, "files": entries}, proof,
                          hashlib.sha256(manifest_bytes).hexdigest(), sealed["sha256"])


def verify_archive_objects(bundle):
    with RecoveryIO() as checks:
        for item in bundle.manifest["files"]:
            object_file = bundle.directory / "objects" / item["sha256"]
            if "contentState" in item:
                checks.submit(verify_zero_filled_trace, object_file, item["path"], item["sha256"], item["bytes"])
            else:
                checks.verify(object_file, item["sha256"], item["bytes"])


def verified_bundle(target):
    bundle = read_bundle_metadata(target)
    verify_archive_objects(bundle)
    return bundle


def _verified_archive_receipt(bundle):
    return {**bundle.proof, "state": "verified", "path": str(bundle.directory), "manifestHash": bundle.manifest_hash}


def verify_recovery(source):
    return {**verified_bundle(pathlib.Path(source).resolve()).proof, "state": "verified"}


def restore_asset(source, target, digest, size, trace_path=None):
    # Check the exact bytes used for the copy, even if an archive object
    # changed after the separate bundle verification.
    content = read_verified(source, digest, size, "recovery_hash_mismatch")
    if trace_path is not None and not zero_filled_trace(trace_path, content):
        raise ValueError("recovery_trace_marker_invalid")
    write_new(target, content)


def restore_files(source, destination):
    return restore_verified_files(verified_bundle(pathlib.Path(source).resolve()), destination)


def restore_sealed_recovery(sealed, destination):
    # In the combined worker, validate every archive object on its copy read.
    # Publish archive evidence only after the isolated readback also passes.
    restored = restore_verified_files(sealed, destination)
    return _verified_archive_receipt(sealed), restored


def restore_verified_files(verified, destination):
    target = pathlib.Path(destination).resolve()
    bundle, manifest, proof, manifest_digest, _ = verified
    # Recheck the manifest before touching the destination and verify the
    # exact bytes of each source object before writing its isolated copy.
    if hashlib.sha256(read_manifest_bytes(bundle)).hexdigest() != manifest_digest:
        raise ValueError("recovery_manifest_invalid")
    private_directory(target)
    data = target / "data"
    if manifest["files"]:
        data.mkdir(mode=0o700)
    parents = {data}
    destinations = []
    with RecoveryIO() as copies:
        for item in manifest["files"]:
            file = data / pathlib.Path(*asset_path(item["path"]).parts)
            parent = file.parent
            if parent not in parents:
                parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                parents.add(parent)
            digest, size = item["sha256"], item["bytes"]
            trace_path = item["path"] if "contentState" in item else None
            copies.submit(restore_asset, bundle / "objects" / digest, file, digest, size, trace_path)
            destinations.append((file, digest, size))
    write_new(target / "canonical.json", (bundle / "canonical.json").read_bytes())
    # Read each destination after every output, including canonical.json, is
    # durable. A file damaged late in the copy phase must still fail restore.
    with RecoveryIO() as checks:
        for file, digest, size in destinations:
            checks.verify(file, digest, size, "recovery_restore_unconfirmed")
    verify_file(target / "canonical.json", manifest["canonical"]["sha256"], None, "recovery_restore_unconfirmed")
    if hashlib.sha256(read_manifest_bytes(bundle)).hexdigest() != manifest_digest:
        raise ValueError("recovery_manifest_invalid")
    return {**proof, "state": "isolated_files_restored", "path": str(target)}
