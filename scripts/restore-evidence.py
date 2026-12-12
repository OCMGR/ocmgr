"""Allowlisted restore evidence only: never copy dump paths, URLs, errors or payloads.

Run by scripts/evidence/restore.sh with VERIFY_OUTCOME (success, failure, or
empty when the restore step never ran) and OCMGR_EVIDENCE_COMMIT.
"""
import datetime
import json
import math
import os
import sys
from pathlib import Path


def read_report(path):
    try:
        report = json.loads(Path(path).read_text())
        return report if isinstance(report, dict) else {}
    except (OSError, ValueError):
        return {}


def number(value):
    try:
        return value if type(value) in (int, float) and math.isfinite(value) and value >= 0 else None
    except OverflowError:
        return None


def successful_check(check):
    return (isinstance(check, dict) and isinstance(check.get("name"), str)
            and bool(check["name"]) and check.get("ok") is True
            and check.get("status", "ok") == "ok"
            and (check["name"] != "vault" or check.get("status") == "ok"))


backup = read_report(sys.argv[1])
restore = read_report(sys.argv[2])
manifest = backup.get("manifest")
manifest = manifest if isinstance(manifest, dict) else {}
checks = restore.get("checks")
checks = checks if isinstance(checks, list) else []
required = {"migrations", "row_counts", "rls", "tenant_read", "vault", "decisions"}
checked = {c["name"] for c in checks if successful_check(c)}
dump_bytes = number(manifest.get("bytes"))
seconds = number(restore.get("seconds"))
# The empty string means the restore step never executed, which is exactly what
# happens when an earlier step (the backup, the bucket, the seed) failed first.
# `skipped` and `cancelled` are the other two ways it did not run. None of them is a restore that was tried and
# came back wrong, and ADR 0033 promises the evidence tells those apart.
step = os.environ.get("VERIFY_OUTCOME", "")
not_run = step in ("", "skipped", "cancelled")
passed = (step == "success" and restore.get("ok") is True and required <= checked
          and all(successful_check(c) for c in checks)
          and dump_bytes is not None and dump_bytes > 0 and seconds is not None)
# Anything else — `failure`, or a value this does not recognise — is failed:
# an unread outcome must not quietly become "we never tried".
outcome = "passed" if passed else "not_run" if not_run else "failed"
result = {
    "date": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "commit": os.environ["OCMGR_EVIDENCE_COMMIT"],
    "dump_size_bytes": dump_bytes,
    "restore_duration_seconds": seconds,
    # restore-test and doctor --verify-restore call the same verifyRestore.
    "doctor_verify_restore": {
        "outcome": outcome,
        "checks": {name: name in checked for name in sorted(required)},
    },
}
Path(sys.argv[3]).write_text(json.dumps(result, indent=2) + "\n")
