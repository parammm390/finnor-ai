"""Produce the release and completion curves from the scored interval and job ledgers."""
import argparse
import csv
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.backends.backend_pdf import PdfPages
from matplotlib.lines import Line2D

INK = "#17283a"
MUTED = "#516477"
GRID = "#e0e7ed"
BLUE = "#2763a4"
TEAL = "#087d73"
ORANGE = "#ad4c22"
GRAY = "#667483"
CLASS_COLORS = {"INTERACTIVE": BLUE, "REALTIME": "#785092", "BACKGROUND": ORANGE, "HEAVY": TEAL}


def load_csv(path):
    with path.open(newline="") as stream:
        return list(csv.DictReader(stream))


def tracks(ax, starts, ends, states, lane, color):
    ranges = []
    for start, end, on in zip(starts, ends, states):
        if not on:
            continue
        if ranges and ranges[-1][1] == start:
            ranges[-1][1] = end
        else:
            ranges.append([start, end])
    ax.broken_barh([(start, end - start) for start, end in ranges], (lane - .32, .64),
                   facecolors=color, linewidth=0)


def step(ax, times, values, **options):
    ax.step(times, values, where="post", **options)


def setup():
    plt.rcParams.update({
        "font.family": "DejaVu Sans", "font.size": 9, "text.color": INK,
        "axes.labelcolor": MUTED, "axes.titlecolor": INK, "axes.edgecolor": GRID,
        "xtick.color": MUTED, "ytick.color": MUTED, "axes.spines.top": False,
        "axes.spines.right": False, "axes.titlelocation": "left", "pdf.fonttype": 42,
        "grid.color": GRID, "grid.linewidth": .6, "axes.axisbelow": True,
    })


def capacity_page(pdf, score, intervals, ledger, control):
    mode = score["mode"]
    tag = score["pair"] if mode == "lending" else score["pair"] + "-" + mode
    subset = [row for row in intervals if row["pair"] == tag]
    jobs = [row for row in ledger if row["pair"] == score["pair"] and row["mode"] == mode]
    starts = [float(row["start_s"]) for row in subset]
    ends = [float(row["end_s"]) for row in subset]
    times = [starts[0], *ends]
    cap = score["capacity"]
    baseline_idle = cap["baselineIdleMs"] / 1000
    new_idle = cap["candidateIdleMs"] / 1000
    ratio = score["ownReduction"]
    shared = score["sharedReduction"]
    fig = plt.figure(figsize=(11.0, 8.5))
    top = fig.add_gridspec(1, 1, left=.12, right=.94, top=.79, bottom=.66)
    body = fig.add_gridspec(2, 2, left=.12, right=.94, top=.58, bottom=.12, wspace=.35, hspace=.71)
    fig.text(.095, .935, "FINNOR  /  COMPUTE GOVERNOR", size=9, weight="bold", color=TEAL)
    suffix = " · forced native stall" if mode == "guard" else ""
    fig.text(.095, .882, score["pair"].replace("-", " ").title() + suffix, size=25, weight="bold")
    reduction = f"{ratio:,.1f}× reduction" if ratio is not None else "zero measured idle"
    shared_text = f"    |    Shared eligible window {shared:,.1f}×" if shared is not None else "    |    Zero shared-window idle"
    fig.text(.095, .835, f"Unused reserve  {baseline_idle:.3f} → {new_idle:.4f} slot-s"
             f"    |    {reduction}{shared_text}", size=10, color=MUTED)

    ax = fig.add_subplot(top[0])
    ax.set_title("Physical reserve occupancy around the first burst", weight="bold")
    tracks(ax, starts, ends, [int(row["baseline_reserve_occupied"]) for row in subset], 0, GRAY)
    tracks(ax, starts, ends, [int(row["candidate_reserve_occupied"]) for row in subset], 1, BLUE)
    tracks(ax, starts, ends, [int(row["candidate_borrow_occupied"]) for row in subset], 1, TEAL)
    max_burst = min(4.0, max(2.8, max(float(job["arrival_ms"]) / 1000 for job in jobs)))
    ax.set(xlim=(0, max_burst), ylim=(-.55, 1.55), yticks=[0, 1], yticklabels=["Baseline", "Lending"],
           xlabel="Seconds since first scheduled arrival")
    ax.grid(axis="x")
    ax.legend(handles=[Line2D([], [], color=GRAY, lw=5, label="Baseline process"),
                       Line2D([], [], color=TEAL, lw=5, label="HEAVY batch held"),
                       Line2D([], [], color=BLUE, lw=5, label="Foreground batch held")],
              loc="upper right", bbox_to_anchor=(1, 1.29), ncol=3, frameon=False, fontsize=8)

    ax = fig.add_subplot(body[0, 0])
    ax.set_title("Cumulative unused reserve", weight="bold")
    for column, color, label in [("baseline_idle_slot_s", GRAY, "Original baseline"),
                                  ("candidate_idle_slot_s", TEAL, "Lending")]:
        step(ax, times, [0, *[float(row[column]) for row in subset]], color=color, lw=2.0, label=label)
    if control:
        control_times = [float(row["end_s"]) for row in control]
        step(ax, [0, *control_times], [0, *[float(row["candidate_idle_slot_s"]) for row in control]],
             color=BLUE, lw=1.4, ls=":", label="Warm, lending off")
    ax.set(xlim=(0, max(ends)), xlabel="Seconds", ylabel="Slot-seconds")
    ax.grid()
    ax.legend(loc="upper left", frameon=False, fontsize=7.7)

    ax = fig.add_subplot(body[0, 1])
    ax.set_title("During shared eligible windows", weight="bold")
    old = [1000 * float(row["baseline_shared_idle_slot_s"]) for row in subset]
    new = [1000 * float(row["candidate_shared_idle_slot_s"]) for row in subset]
    step(ax, times, [0, *new], color=TEAL, lw=2, label="Lending")
    step(ax, times, [0, *[x / 100 for x in old]], color=GRAY, lw=1.3, ls="--", label="1/100 of baseline")
    last_change = max((time for time, a, b, c, d in zip(ends[1:], old, old[1:], new, new[1:]) if a != b or c != d), default=1)
    ax.set(xlim=(0, max(1.3, last_change * 1.10)), xlabel="Seconds", ylabel="Unused slot-ms")
    ax.grid()
    ax.legend(loc="upper left", frameon=False, fontsize=7.7)

    ax = fig.add_subplot(body[1, 0])
    ax.set_title("Exact, on-time completions", weight="bold")
    for kind, color in CLASS_COLORS.items():
        for arm, linestyle in [("baseline", "--"), ("candidate", "-")]:
            values = sorted(float(row["completed_ms"]) / 1000 for row in jobs
                            if row["class"] == kind and row["arm"] == arm and row["on_time"] == "1")
            use = [0, *values, max(ends)]
            counts = [0, *range(1, len(values) + 1), len(values)]
            step(ax, use, counts, color=color, lw=1.5, linestyle=linestyle)
    ax.set(xlim=(0, max(ends)), xlabel="Seconds", ylabel="Jobs")
    ax.grid()
    ax.legend(handles=[Line2D([], [], color=color, lw=2, label=kind.title()) for kind, color in CLASS_COLORS.items()],
              loc="upper left", frameon=False, fontsize=7.5, ncol=2, columnspacing=.8)

    ax = fig.add_subplot(body[1, 1])
    ax.set_title("Interactive arrival-to-completion", weight="bold")
    for arm, color, linestyle in [("baseline", GRAY, "--"), ("candidate", BLUE, "-")]:
        all_interactive = [row for row in jobs if row["class"] == "INTERACTIVE" and row["arm"] == arm]
        values = sorted(float(row["completed_ms"]) - float(row["arrival_ms"]) for row in all_interactive if row["completed_ms"])
        step(ax, [min(values[0], 10), *values], [0, *[i / len(all_interactive) for i in range(1, len(values) + 1)]],
             color=color, linestyle=linestyle, lw=2, label=arm.title())
    for q in (.95, .99):
        ax.axhline(q, color=GRID, lw=.8)
    ax.set(xscale="log", ylim=(0, 1.02), xlabel="Latency in ms, logarithmic scale", ylabel="Share of offered")
    ax.grid(axis="x")
    ax.legend(loc="lower right", frameon=False, fontsize=7.7)
    fig.text(.095, .041, "Baseline ends at wait4. Lending ends at the final command return or observed process exit.  "
             "Completion lines are solid for lending and dashed for baseline.", size=7.9, color=MUTED)
    pdf.savefig(fig)
    plt.close(fig)


def fault_page(pdf, faults):
    fig = plt.figure(figsize=(11, 8.5))
    grid = fig.add_gridspec(len(faults), 1, left=.125, right=.93, top=.77, bottom=.20, hspace=1.02)
    fig.text(.095, .935, "FINNOR  /  PHYSICAL HANDBACK", size=9, weight="bold", color=TEAL)
    fig.text(.095, .882, "A stopped process still owns the seat", size=23, weight="bold")
    fig.text(.095, .835, "Measured from arrival of foreground demand. Each trace uses the original job IDs and deadlines.",
             size=10, color=MUTED)
    for i, result in enumerate(faults):
        ax = fig.add_subplot(grid[i, 0])
        release = result["releaseMs"]
        stopped = result["exitMs"]
        done = result["foregroundDoneMs"]
        restart = result["replacementReadyMs"]
        horizon = max(done * 1.12, release * 1.25)
        tracks(ax, [0], [stopped], [True], 2, ORANGE)
        tracks(ax, [0], [release], [True], 1, TEAL)
        tracks(ax, [release], [restart], [True], 0, GRAY)
        tracks(ax, [restart], [done], [True], 0, BLUE)
        ax.axvline(release, color=TEAL, lw=1, ls=":")
        ax.set_title(result["mode"].capitalize() + f" handback   ·   exit {stopped:.1f} ms   ·   permit return {release:.1f} ms",
                     weight="bold")
        ax.set(xlim=(0, horizon), ylim=(-.55, 2.55), yticks=[0, 1, 2],
               yticklabels=["Replacement", "Old seat charged", "Native alive"],
               xlabel="Milliseconds after foreground demand")
        ax.grid(axis="x")
        ax.text(0, -.55, f"Resumed at checkpoint {result['cursor']} under a fresh claim. "
                f"Lost native work {result['lostNativeCpuMs']:.2f} CPU-ms. "
                f"Both foreground jobs completed by {done:.1f} ms.",
                transform=ax.transAxes, color=MUTED, fontsize=8.3)
    fig.text(.095, .055, "Gray shows replacement startup. Blue shows time from ready workers to the last durable foreground completion.",
             size=8, color=MUTED)
    pdf.savefig(fig)
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("scores", type=Path)
    parser.add_argument("curves", type=Path)
    parser.add_argument("jobs", type=Path)
    parser.add_argument("faults", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    setup()
    scores = json.loads(args.scores.read_text())
    faults = json.loads(args.faults.read_text())
    intervals, jobs = load_csv(args.curves), load_csv(args.jobs)
    with PdfPages(args.output, metadata={"Title": "FINNOR foreground reserve replay", "Subject": "Capacity, exact completions and physical handback"}) as pdf:
        for score in sorted((row for row in scores if row["mode"] != "unloaned"), key=lambda row: (row["mode"] != "lending", row["pair"])):
            control = [row for row in intervals if row["pair"] == score["pair"] + "-unloaned"]
            capacity_page(pdf, score, intervals, jobs, control)
        fault_page(pdf, faults)


if __name__ == "__main__":
    main()
