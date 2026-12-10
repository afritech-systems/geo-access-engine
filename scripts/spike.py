#!/usr/bin/env python3
"""GPU spike: measure real time and cost per clip on a RunPod Serverless endpoint.

Usage:
  RUNPOD_API_KEY=... python3 scripts/spike.py --endpoint <ENDPOINT_ID> --gpu-rate 1.89 \
      --workflow ltx25_t2v --seconds 5 10 --resolution 720 1080 --aspect 9:16 16:9

--gpu-rate is the endpoint GPU's $/hour (RunPod serverless list: L40S 1.89, H100 5.89, 4090 1.34).
Writes results to spike_results.csv and prints a table. No upload_url is sent, so clips are
rendered and measured, then discarded by the worker.
"""
import argparse
import csv
import itertools
import os
import sys
import time

import requests

API = "https://api.runpod.ai/v2"
PROMPT = ("Cinematic medium close-up of a young Zambian woman with long braids and gold hoop earrings, "
          "standing on a Lusaka rooftop at dusk, warm golden light, city lights behind her, she turns "
          "toward the camera and smiles, gentle wind in her hair, shallow depth of field")


def run(endpoint, key, payload):
    h = {"Authorization": f"Bearer {key}"}
    r = requests.post(f"{API}/{endpoint}/run", json={"input": payload}, headers=h, timeout=30)
    r.raise_for_status()
    job = r.json()["id"]
    while True:
        s = requests.get(f"{API}/{endpoint}/status/{job}", headers=h, timeout=30).json()
        if s["status"] in ("COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"):
            return s
        time.sleep(3)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--endpoint", required=True)
    ap.add_argument("--gpu-rate", type=float, required=True, help="$/hour for the endpoint GPU")
    ap.add_argument("--workflow", default="ltx25_t2v")
    ap.add_argument("--seconds", type=float, nargs="+", default=[5, 10])
    ap.add_argument("--resolution", type=int, nargs="+", default=[720])
    ap.add_argument("--aspect", nargs="+", default=["16:9"])
    ap.add_argument("--repeats", type=int, default=2, help="first run usually includes a cold start")
    ap.add_argument("--prompt", default=PROMPT)
    a = ap.parse_args()
    key = os.environ.get("RUNPOD_API_KEY") or sys.exit("Set RUNPOD_API_KEY")

    rows = []
    for secs, res, asp in itertools.product(a.seconds, a.resolution, a.aspect):
        for i in range(a.repeats):
            s = run(a.endpoint, key, {"workflow": a.workflow, "prompt": a.prompt, "seconds": secs,
                                      "resolution": res, "aspect": asp, "seed": 42})
            exec_s = s.get("executionTime", 0) / 1000
            delay_s = s.get("delayTime", 0) / 1000
            out = s.get("output") or {}
            cost = exec_s * a.gpu_rate / 3600
            row = {"workflow": a.workflow, "seconds": secs, "resolution": res, "aspect": asp, "run": i + 1,
                   "status": s["status"], "queue_and_cold_s": round(delay_s, 1), "exec_s": round(exec_s, 1),
                   "cost_usd": round(cost, 4), "cost_per_video_second": round(cost / secs, 4),
                   "width": out.get("width"), "height": out.get("height"), "error": s.get("error", "")}
            rows.append(row)
            print(row, flush=True)

    with open("spike_results.csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    print("\nSaved spike_results.csv")


if __name__ == "__main__":
    main()
