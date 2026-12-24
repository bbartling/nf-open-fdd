#!/usr/bin/env python3
"""Verify the plugin's copies of core data against core-pin.json.

The plugin ships files made from bbartling/open-fdd at one pinned commit (scripts/take_core.py). core-pin.json records
that commit and the sha256 of every copy, so this check needs no core checkout.

    python scripts/check_core_pin.py                     # no copy was edited, removed or added
    python scripts/check_core_pin.py --against .core     # also: each copy is what the pinned core gives

Hashes are taken over LF line endings, so a CRLF checkout on Windows still matches.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

import take_core

ROOT = take_core.ROOT


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--against", type=Path, help="core checkout at the pinned commit")
    args = ap.parse_args(argv)
    pin = json.loads(take_core.PIN.read_text(encoding="utf-8"))
    core, files = pin["core"], pin["files"]
    problems = []
    for rel, want in files.items():
        path = ROOT / rel
        if not path.is_file():
            problems.append(f"missing {rel}")
        elif take_core.digest(take_core.read(path)) != want:
            problems.append(f"changed {rel}: edit it in bbartling/open-fdd and take the new core")
    owned = {p.relative_to(ROOT).as_posix() for d in take_core.OWNED for p in (ROOT / d).rglob("*") if p.is_file() and "__pycache__" not in p.parts}
    problems += [f"unpinned file {rel} (run scripts/take_core.py)" for rel in sorted(owned - set(files))]
    if args.against is not None:
        head = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=args.against, capture_output=True, text=True, check=True
        ).stdout.strip()
        if head != core["commit"]:
            problems.append(f"{args.against} is at {head[:8]}, not the pinned {core['commit'][:8]}")
        problems += take_core.problems(args.against)
    if problems:
        print("core pin check failed:\n  " + "\n  ".join(problems), file=sys.stderr)
        return 1
    print(f"core pin OK: core {core['version']} ({core['commit'][:8]}), {len(files)} files")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
