"""Fictional event replay. These are instrumented decisions, never interview evidence."""
from .cases import row


def incidents():
    return [
        row("H0", "site", "policy", {"rule":"queue before dispatch","veto":"controller",
                "limits":{"feeder":8}}, "posted policy", at=0),
        row("H1", "team", "roster", {"lead":"expert","trainee":"novice","controller":"veto"},
            "duty roster", at=0),
        row("H2", "J7", "queue", "pending", "dispatch board", at=1),
        row("H3", "J7", "proposal", {"actor":"lead","action":"local","cue":None},
            "decision log", at=2),
        row("H4", "J7", "feeder", 4, "bay clock", "min", at=2, seen={"lead":3,"auditor":4,"trainee":7}),
        row("H5", "J7", "feeder", 4, "screen copy", "min", at=3, parents=["H4"]),
        row("H6", "J7", "proposal", {"actor":"trainee","action":"local","cue":"H2"},
            "training log", at=3),
        row("H7", "J7", "proposal", {"actor":"lead","action":"direct","cue":"H4"},
            "decision log", at=4),
        row("H8", "J7", "feeder", 4, "belt encoder", "min", at=4),
        row("H9", "J7", "dispatch", {"actor":"lead","action":"direct","order":"K7"},
            "dock scan", at=5),
        row("H10", "J7", "received", 27, "recipient scan", "min", at=27),
        row("H11", "J7", "terms", {"order":"K7","due":30,"price":26000}, "executed terms", at=0),
        row("H12", "J7", "posted", 26000, "accounting", "USD cent", at=28),
        row("H13", "J8", "dispatch", {"actor":"lead","action":"direct","order":"K8"},
            "dock scan", at=8),
        row("H14", "J8", "posted", -10000, "invoice register", "USD cent", at=9),
        row("H15", "J8", "exception", "verbal waiver noted", "shift notebook", at=8,
            uncertainty="unverified"),
        row("H16", "J8", "waiver", False, "control ledger", at=8),
        row("H17", "J8", "waiver", True, "operations ledger", at=8),
        row("H18", "J8", "queue", "pending", "paper file", at="03/04/26", seen={"auditor":8}),
        row("H19", "J8", "waiver", True, "private file", at=7, rights=["controller"]),
        row("H20", "J8", "waiver", True, "operations export", at=9, parents=["H17"]),
        row("H21", "J8", "waiver", False, "operations ledger", at=8,
            seen={"auditor":33}, rev=2, replaces="H17"),
    ]
