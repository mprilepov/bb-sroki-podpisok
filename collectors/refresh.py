"""Refresh the sidebar's local, read-only subscription evidence.

Usage: refresh.py [--gmail]

Without --gmail only the providers' own data is collected (Claude status and
plan, Codex paid period and free resets). --gmail also reads Anthropic receipts
from Gmail through multi-gmail-mcp; nothing touches Gmail without the flag."""
import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DEST = Path.home() / ".bb/subscription-periods/current.json"
# Dates confirmed by hand on the provider's billing page. Used only while they
# are in the future and later than what the mail shows; a newer receipt wins.
MANUAL = Path.home() / ".bb/subscription-periods/manual.json"


def collect(argv):
    raw = subprocess.run(argv, cwd=ROOT, check=True, capture_output=True, timeout=240)
    return json.loads(raw.stdout)


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    unknown = [a for a in args if a != "--gmail"]
    if unknown:
        sys.exit("Неизвестный параметр: " + " ".join(unknown) + " (есть только --gmail)")
    records = collect([sys.executable, "collect-pool.py"])
    mail = {}
    if "--gmail" in args:
        try:
            mail = collect(["node", "collect-mail.mjs"])
        except (subprocess.SubprocessError, OSError, ValueError):
            mail = {}
    write(merge(records, mail, read_manual()))


def read_manual():
    try:
        return json.loads(MANUAL.read_text())
    except (OSError, ValueError):
        return {}


def merge(records, mail, manual):
    now = datetime.now(timezone.utc).isoformat()
    for email, record in mail.items():
        key = "claude:" + email.lower()
        if key in records:
            live = {k: records[key][k] for k in ("status", "plan") if records[key].get(k)}
            records[key] = {**records[key], **record, **live, "checkedAt": now}
    today = datetime.now(timezone.utc).date().isoformat()
    for key, entry in manual.items():
        until = entry.get("paidUntil") if isinstance(entry, dict) else None
        if key not in records or not isinstance(until, str) or until < today:
            continue
        if records[key].get("status") not in (None, "active"):
            continue
        current = records[key].get("paidUntil")
        # A payment problem seen in the mail beats an older hand-checked date.
        if current is None and "проблема" in (records[key].get("note") or ""):
            continue
        if current is None or until > current:
            # Only the date changes: status, plan and Codex resets stay.
            records[key] = {**records[key], "paidUntil": until, "checkedAt": entry.get("checkedAt"),
                            "note": entry.get("note") or "Сверено на странице оплаты"}
    # The provider's own status beats any date: an unpaid account has no paid period.
    for record in records.values():
        if record.get("status") not in (None, "active"):
            record["paidUntil"] = None
    return records


def write(records):
    DEST.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=DEST.parent, delete=False) as tmp:
        json.dump(records, tmp, ensure_ascii=False)
    os.replace(tmp.name, DEST)


if __name__ == "__main__":
    main()
