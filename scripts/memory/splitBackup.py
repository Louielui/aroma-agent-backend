"""Member operations for a candidate-bound backup with separate receipts.

The native coordinator owns the attempt, deadlines and authorization. These
operations have no command-line entry and do not mint promotion authority.
"""

import hashlib
import json
import pathlib

from backupRecovery import (
    RecoveryIO,
    encode,
    read_bundle_metadata,
    restore_sealed_recovery,
    seal_recovery,
    stage_recovery,
    verify_archive_objects,
    verify_file,
)

TABLES = ("records", "audit", "principals", "access_audit")


def digest(value):
    return hashlib.sha256(encode(value).encode("utf-8")).hexdigest()


async def capture(destination, data_root, snapshot_database):
    staged = stage_recovery(destination, data_root)
    snapshot_path = pathlib.Path(destination) / "snapshot.json"
    saved = await snapshot_database(snapshot_path)
    bundle = seal_recovery(staged, snapshot_path)
    return {"stage": "capture", "state": "SEALED", "snapshotSha256": saved["sha256"],
            "manifestSha256": bundle.manifest_digest, "files": bundle.proof["files"]}


def captured_bundle(source, proof):
    bundle = read_bundle_metadata(pathlib.Path(source))
    snapshot = json.loads((bundle.directory / "canonical.json").read_bytes())
    if proof["stage"] != "capture" or proof["state"] != "SEALED" or \
            bundle.manifest_digest != proof["manifestSha256"] or bundle.proof["files"] != proof["files"] or \
            snapshot["sha256"] != proof["snapshotSha256"] or digest(snapshot["snapshot"]) != snapshot["sha256"]:
        raise ValueError("capture_binding_unconfirmed")
    return bundle, snapshot["snapshot"]["tables"]


async def restore(source, destination, capture_proof, restore_database):
    bundle, _ = captured_bundle(source, capture_proof)
    _, files = restore_sealed_recovery(bundle, destination)
    db = await restore_database(pathlib.Path(destination) / "canonical.json")
    if db["sha256"] != capture_proof["snapshotSha256"] or db["tables"] != len(TABLES):
        raise ValueError("restore_values_unconfirmed")
    return {"stage": "restore", "state": "RESTORED", "captureSha256": digest(capture_proof),
            "database": db["database"], "files": files["files"]}


async def independent_verify(source, destination, capture_proof, restore_proof, read_restored_tables):
    bundle, expected = captured_bundle(source, capture_proof)
    if restore_proof["stage"] != "restore" or restore_proof["state"] != "RESTORED" or \
            restore_proof["captureSha256"] != digest(capture_proof) or restore_proof["files"] != bundle.proof["files"]:
        raise ValueError("restore_binding_unconfirmed")
    verify_archive_objects(bundle)
    target = pathlib.Path(destination)
    verify_file(target / "canonical.json", bundle.manifest["canonical"]["sha256"], None,
                "recovery_restore_unconfirmed")
    with RecoveryIO() as checks:
        for row in bundle.manifest["files"]:
            checks.verify(target / "data" / row["path"], row["sha256"], row["bytes"])
    actual = await read_restored_tables(restore_proof["database"])
    if set(actual) != set(TABLES) or any(actual[table] != expected[table] for table in TABLES):
        raise ValueError("restore_values_unconfirmed")
    captured_bundle(source, capture_proof)
    return {"stage": "independent", "state": "VERIFIED", "restoreSha256": digest(restore_proof),
            "snapshotSha256": capture_proof["snapshotSha256"], "manifestSha256": bundle.manifest_digest,
            "files": bundle.proof["files"], "tableSha256": {name: digest(actual[name]) for name in TABLES}}
