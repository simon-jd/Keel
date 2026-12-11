#!/usr/bin/python3 -IB
"""Summarize the rows of TestIsolationOverheadMeasurement: summarize.py ROWS > SUMMARY"""
import collections
import json
import statistics
import sys

values = collections.defaultdict(list)
with open(sys.argv[1], encoding="utf-8") as rows:
    for row in map(json.loads, rows):
        if row["repetition"] > 0:  # 0 is the warm-up
            values[row["metric"], row["runtime"]].append(row["ms"])

summary = {}
for metric in sorted({metric for metric, _ in values}):
    summary[metric] = {
        runtime: {
            "n": len(ms),
            "median_ms": round(statistics.median(ms), 1),
            "min_ms": round(min(ms), 1),
            "max_ms": round(max(ms), 1),
        }
        for runtime in ("runc", "runsc")
        for ms in [values[metric, runtime]]
    }
    summary[metric]["runsc_over_runc_median"] = round(
        statistics.median(values[metric, "runsc"]) / statistics.median(values[metric, "runc"]), 2)
print(json.dumps(summary, indent=2))
