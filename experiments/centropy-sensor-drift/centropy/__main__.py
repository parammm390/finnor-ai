"""Stateless, stdin-only recommendation interface. No provider or network operations."""
import argparse
import json
import sys
from .records import encode
from .reason import plan, decide
from .audit import reconstruct
from .start import baseline


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("operation", nargs="?", choices=("plan","decide","audit","v0"), default="plan")
    op = cli.parse_args().operation
    payload = json.load(sys.stdin)
    if op=="plan":
        return plan(payload)
    if op=="decide":
        return decide(payload["records"], payload["before"], payload.get("answer"))
    if op=="audit":
        return reconstruct(payload["records"], payload["minute"])
    return baseline(payload)


if __name__ == "__main__":
    try:
        print(encode(main()))
    except (ValueError, KeyError, TypeError, StopIteration) as exc:
        print(encode(dict(status="hold", reason=str(exc))), file=sys.stderr)
        sys.exit(2)
