"""Admission for scheduled, manual and Bridge backup-and-verify requests."""
import contextlib
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import threading
import time

from backupPoolCounters import measure, require

GIB = 1 << 30
LEDGER = Path("C:/ProgramData/AromaXiangXiang/backup-protection/v1/ledger.sqlite")
OUTPUT = Path("C:/Aroma/hindsight-runtime/backups")
PIN = Path("C:/Program Files/AromaXiangXiang/backup-protection/v1/policy.sha256")
NAME = re.compile(r"memory-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json")
HASH = re.compile(r"[0-9a-f]{64}")
TRANSIENT = {errno.EBUSY: "busy", errno.EAGAIN: "unavailable"}
DELAYS = (1800, 7200)


def checked_path(path):
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError("invalid_path")
    for node in (*reversed(path.parents), path):
        info = node.lstat()
        if getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or stat.S_ISLNK(info.st_mode):
            raise ValueError("unexpected_link")
    return path


def blocked(reason, wait=300):
    return dict(state="backup_protection_blocked", reason=reason, retryAfterSeconds=wait, ownerAlert=True)


def bind_recovery(db, canonical, canonical_sha, evidence_sha):
    from backupAllocation import identity
    if not HASH.fullmatch(canonical_sha) or not HASH.fullmatch(evidence_sha):
        raise ValueError("recovery_evidence_unverified")
    db.execute("INSERT INTO recovery_bindings VALUES(?,?,?,?)",
               (str(canonical), json.dumps(identity(canonical)), canonical_sha, evidence_sha))


def incident_fingerprint(state):
    values = [state[k] for k in ("active","hold","failures","last_good_sha","last_good_path")]
    return hashlib.sha256(json.dumps(values, separators=(",",":")).encode()).hexdigest()


def repair_ticket(db, pin, state, policy_sha, now):
    # Supplied only by an independently approved administrative publisher, outside the worker-writable ledger.
    # An unresolved in-flight claim is deliberately ineligible for this procedure.
    order = pin.with_name("incident-resolution.json")
    if not os.path.lexists(order):
        return None
    checked_path(order)
    if order.stat().st_size > 4096 or order.stat().st_nlink != 1:
        return None
    item = json.loads(order.read_bytes())
    if (item["scope"] != "one_settled_incident_retry" or not re.fullmatch(r"[0-9a-f]{32}",item["id"])
            or not 0 < item["expires"] - item["issued"] <= 600 or not item["issued"] <= now < item["expires"]
            or item["incident"] != incident_fingerprint(state) or item["policySha256"] != policy_sha
            or not HASH.fullmatch(item["repairEvidenceSha256"])
            or db.execute("SELECT 1 FROM repair_claims WHERE id=?", (item["id"],)).fetchone()):
        return None
    evidence = checked_path(pin.with_name("repair-" + item["repairEvidenceSha256"] + ".json"))
    if evidence.stat().st_size > 65536 or evidence.stat().st_nlink != 1:
        return None
    raw = evidence.read_bytes()
    if hashlib.sha256(raw).hexdigest() != item["repairEvidenceSha256"]:
        return None
    proof = json.loads(raw)
    if not (proof["state"] == "independently_verified_repair" and proof["incident"] == item["incident"]
            and proof["workerExitVerified"] is True and proof["artifactsAccounted"] is True
            and proof["workerSha256"] == hashlib.sha256(Path(__file__).with_name("backupStructured.py").read_bytes()).hexdigest()):
        return None
    return item["id"]


@contextlib.contextmanager
def ledger(file):
    checked_path(file)
    if not file.is_file() or file.stat().st_nlink != 1:
        raise ValueError("invalid_ledger")
    db = sqlite3.connect(file.as_uri() + "?mode=rw", uri=True, timeout=2, isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA synchronous=FULL")
        db.execute("BEGIN IMMEDIATE")
        yield db
        db.commit()
    except BaseException:
        db.rollback()
        raise
    finally:
        db.close()


def resource_check(policy, reading, disk_free):
    fields = ("pagedBytes", "nonpagedBytes", "fmscPagedBytes", "fmscNonpagedBytes")
    if any(type(obj[k]) is not int or obj[k] < 0 for obj in (policy["baseline"], reading) for k in fields):
        raise ValueError("counter_invalid")
    if type(reading["availableMiB"]) is not int or not math.isfinite(reading["boot"]) or reading["boot"] <= 0:
        raise ValueError("counter_invalid")
    require(policy["baseline"], reading)
    sizes = [policy[key] for key in ("reserveBytes", "attemptBytes", "failedLimitBytes")]
    if any(type(x) is not int or x <= 0 for x in sizes):
        raise ValueError("disk_budget_unverified")
    if disk_free < sizes[0] + sizes[1]:
        raise ValueError("disk_reserve")


def valid_proof(value, target):
    saved, restored = value["saved"], value["restored"]
    rec, files = value["recovery"], value["filesRestored"]
    bundle = Path(str(target) + ".recovery")
    digest = saved["sha256"]
    counts = saved["counts"]
    return (saved["state"] == "saved" and HASH.fullmatch(digest) and restored["state"] == "verified"
            and set(counts) == {"records", "audit", "principals", "access_audit"}
            and all(type(n) is int and n >= 0 for n in counts.values())
            and rec["tables"] == counts and all(type(n) is int for n in rec["tables"].values())
            and rec["credentials"] == "excluded_reauthorize_on_new_machine"
            and rec["hindsight"] == "derived_index_rebuild_from_canonical_scoped_records"
            and rec.get("zeroFilledTraceFiles", 0) == files.get("zeroFilledTraceFiles", 0)
            and type(rec.get("zeroFilledTraceFiles", 0)) is int and 0 <= rec.get("zeroFilledTraceFiles", 0) <= rec["files"]
            and restored["tables"] == 4 and restored["sha256"] == digest
            and restored["database"] == "xiangxiang_restore_" + digest[:12]
            and rec["state"] == "verified" and HASH.fullmatch(rec["manifestHash"])
            and files["state"] == "isolated_files_restored" and Path(rec["path"]) == bundle
            and all(rec[key] == files[key] for key in ("tables", "credentials", "hindsight"))
            and type(rec["files"]) is int and type(files["files"]) is int and rec["files"] >= 0 and rec["files"] == files["files"]
            and Path(value["path"]) == bundle / "canonical.json" and Path(files["path"]) == Path(str(bundle) + ".restore"))


def admit(db, job, output, sample, now, pin):
    policy_row = db.execute("SELECT material,sha FROM policy WHERE id=1").fetchone()
    raw = policy_row["material"]
    checked_path(pin)
    if pin.stat().st_size > 68 or pin.stat().st_nlink != 1:
        raise ValueError("policy_pin")
    if hashlib.sha256(raw.encode()).hexdigest() != policy_row["sha"] or pin.read_text().strip() != policy_row["sha"]:
        raise ValueError("policy_integrity")
    policy = json.loads(raw)
    state = db.execute("SELECT * FROM control WHERE id=1").fetchone()
    if state is None or not HASH.fullmatch(state["last_good_sha"]):
        raise ValueError("missing_recovery_point")
    if state["active"]:
        return blocked("in_flight_or_uncertain")
    if db.execute("SELECT 1 FROM cleanup_intents WHERE status='pending' LIMIT 1").fetchone():
        return blocked("incident_requires_review")
    permit = repair_ticket(db, pin, state, policy_row["sha"], now) if state["hold"] else None
    if state["hold"] and not permit:
        return blocked(state["hold"])
    if now < state["next_at"] and not permit:
        return blocked("backoff", min(7200, max(1, math.ceil(state["next_at"] - now))))
    canonical = Path(state["last_good_path"])
    expected_dir = canonical.parent.name.removesuffix(".recovery")
    if (canonical.parent.parent != output or canonical.name != "canonical.json" or
            canonical.parent.name != expected_dir + ".recovery" or not NAME.fullmatch(expected_dir)):
        raise ValueError("invalid_recovery_point")
    checked_path(canonical)
    from backupAllocation import identity
    binding = db.execute("SELECT * FROM recovery_bindings WHERE path=?", (str(canonical),)).fetchone()
    if (not binding or identity(canonical) != json.loads(binding["identity"]) or
            not HASH.fullmatch(binding["canonical_sha"]) or not HASH.fullmatch(binding["evidence_sha"])):
        raise ValueError("recovery_point_changed")
    with canonical.open("rb") as existing:
        if not existing.read(100).startswith(('{"sha256":"' + state["last_good_sha"] + '","snapshot":').encode()):
            raise ValueError("recovery_point_binding")
    try:
        free = shutil.disk_usage(output).free
        resource_check(policy, sample(), free)
        reserved = db.execute("""SELECT coalesce(sum(max(a.reservation,coalesce(u.allocated_lower_bound,0))),0)
            FROM attempts a LEFT JOIN artifact_usage u ON a.job=u.job WHERE a.status IN ('failed','started')""").fetchone()[0]
        carried = policy["carriedFailedBytes"]
        if type(carried) is not int or carried < 0 or policy.get("carriedInventoryComplete") is not True:
            raise ValueError("disk_budget_unverified")
        if reserved + carried + policy["attemptBytes"] > policy["failedLimitBytes"]:
            raise ValueError("failed_capacity")
    except (ValueError, OSError, KeyError, TypeError, OverflowError) as exc:
        reason = str(exc) if str(exc) in RESOURCE_CODES else "resource_unverified"
        db.execute("UPDATE control SET alert=?,next_at=? WHERE id=1", (reason, now + 300))
        return blocked(reason)
    if db.execute("SELECT 1 FROM attempts WHERE job=?", (job,)).fetchone():
        return blocked("consumed")
    target = output / ("memory-" + job + ".json")
    if any(os.path.lexists(str(target) + suffix) for suffix in ("", ".recovery", ".recovery.restore")):
        return blocked("destination_unverified")
    if permit:
        db.execute("INSERT INTO repair_claims VALUES(?,?,?)", (permit,job,now))
    db.execute("INSERT INTO attempts(job,status,reservation,started_at) VALUES(?, 'started', ?, ?)", (job, policy["attemptBytes"], now))
    db.execute("UPDATE control SET active=?,alert='attempt_in_progress' WHERE id=1", (job,))
    return policy, free


RESOURCE_CODES = {"boot_changed", "combined_pool_growth_limit", "fmsc_growth_limit", "available_ram_below_floor",
                  "disk_reserve", "failed_capacity", "disk_budget_unverified"}


def running_resources(policy, initial_free, output, sample):
    free = shutil.disk_usage(output).free
    # Admission has already reserved the attempt budget. Preserve the operating reserve throughout.
    resource_check(policy, sample(), free + policy["attemptBytes"])
    if initial_free - free > policy["attemptBytes"]:
        raise ValueError("attempt_disk_budget")


@contextlib.contextmanager
def watch_attempt(file, job, policy, free, output, sample):
    stop = threading.Event()
    def watch():
        while not stop.wait(1):
            try:
                running_resources(policy, free, output, sample)
            except Exception as exc:
                cause = str(exc) if str(exc) in RESOURCE_CODES | {"attempt_disk_budget"} else "resource_unverified"
                try:
                    with ledger(file) as db:
                        db.execute("UPDATE attempts SET cause=? WHERE job=? AND status='started'", (cause, job))
                        db.execute("UPDATE control SET alert=?,hold='incident_requires_review' WHERE active=?", (cause, job))
                finally:
                    # This is the dedicated backup process. The durable claim remains uncertain until reconciled.
                    os._exit(75)
    thread = threading.Thread(target=watch, name="backup-resource-monitor", daemon=True)
    thread.start()
    try:
        yield
        running_resources(policy, free, output, sample)
    finally:
        stop.set()
        thread.join()


async def guarded(target, work, *, file=LEDGER, output=OUTPUT, sample=measure, clock=time.time, pin=PIN):
    target = Path(target)
    match = NAME.fullmatch(target.name)
    if not match or target.parent != output:
        return blocked("destination_unverified")
    job = match[1]
    try:
        checked_path(output)
        with ledger(file) as db:
            decision = admit(db, job, output, sample, clock(), pin)
        if isinstance(decision, dict):
            return decision
        policy, free = decision
        failure = None
        try:
            with watch_attempt(file, job, policy, free, output, sample):
                value = await work(str(target))
                if not valid_proof(value, target):
                    raise ValueError("proof_invalid")
        except Exception as exc:
            phase = getattr(exc, "backup_phase", "unknown")
            if phase not in {"stage_files", "snapshot_database", "verify_database", "seal_bundle", "restore_files"}:
                phase = "unknown"
            failure = TRANSIENT.get(exc.errno, "worker_unverified") if isinstance(exc, OSError) else "worker_unverified"
            if str(exc) in RESOURCE_CODES | {"attempt_disk_budget", "proof_invalid"}:
                failure = str(exc)
        with ledger(file) as db:
            state = db.execute("SELECT * FROM control WHERE id=1").fetchone()
            if state["active"] != job:
                raise ValueError("claim_changed")
            if failure is None:
                body = json.dumps(value, sort_keys=True, separators=(",",":")).encode()
                if len(body) > 65536:
                    raise ValueError("unexpected_receipt_size")
                proof_sha = hashlib.sha256(body).hexdigest()
                db.execute("INSERT INTO success_receipts VALUES(?,?)", (proof_sha, body))
                bind_recovery(db, Path(value["path"]), value["canonicalFileSha256"], proof_sha)
                db.execute("UPDATE attempts SET status='verified',completed_at=? WHERE job=?", (clock(),job))
                db.execute("UPDATE control SET active=NULL,alert=NULL,hold=NULL,next_at=?,failures='[]',last_good_sha=?,last_good_path=? WHERE id=1",
                           (clock()+1800, value["restored"]["sha256"], value["path"]))
                return value
            causes = json.loads(state["failures"])
            fingerprint = phase + "/" + failure
            hold = state["hold"] or failure not in TRANSIENT.values() or fingerprint in causes or len(causes) >= len(DELAYS)
            wait = 300 if hold else DELAYS[len(causes)]
            reason = "incident_requires_review" if hold else failure
            db.execute("UPDATE attempts SET status='failed',cause=?,completed_at=? WHERE job=?", (fingerprint, clock(), job))
            from backupAllocation import account_failed
            account_failed(db, output, job)
            db.execute("UPDATE control SET active=NULL,hold=?,alert=?,failures=?,next_at=? WHERE id=1",
                       (reason if hold else None, reason, json.dumps(causes+[fingerprint]), clock()+wait))
            return {**blocked(reason, wait), "workAttempted": True}
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, IndexError, OverflowError):
        return blocked("protection_unavailable")

