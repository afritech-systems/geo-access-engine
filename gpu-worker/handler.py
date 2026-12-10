"""RunPod Serverless handler: renders one scene clip with ComfyUI.

Input (job["input"]):
  workflow:     name of a template in workflows/ (default "ltx25_t2v")
  prompt:       positive prompt for the scene
  negative:     optional negative prompt
  image_url:    optional keyframe / character reference (switches to the i2v template)
  seconds:      clip length (default 5)
  aspect:       "9:16" | "16:9" | "1:1"
  resolution:   480 | 720 | 1080 (short side)
  fps:          default 24
  seed:         optional int
  upload_url:   presigned PUT url (Lovable Cloud / Supabase Storage signed upload URL)
  upload_headers: optional dict of extra headers for the PUT

Output: {"ok": true, "width", "height", "frames", "fps", "seconds", "gpu_seconds", "bytes", "seed"}
"""
import json
import os
import random
import subprocess
import time
import urllib.request
import uuid
from pathlib import Path

import requests
import runpod

COMFY = os.environ.get("COMFY_URL", "http://127.0.0.1:8188")
COMFY_INPUT = Path(os.environ.get("COMFY_INPUT_DIR", "/comfyui/input"))
COMFY_OUTPUT = Path(os.environ.get("COMFY_OUTPUT_DIR", "/comfyui/output"))
WORKFLOWS = Path(__file__).parent / "workflows"
TIMEOUT = int(os.environ.get("RENDER_TIMEOUT_SECONDS", "900"))

ASPECTS = {"9:16": (9, 16), "16:9": (16, 9), "1:1": (1, 1)}


def dims(aspect: str, short_side: int) -> tuple[int, int]:
    """Width/height rounded to multiples of 32, which video diffusion models require."""
    w, h = ASPECTS.get(aspect, (16, 9))
    if w >= h:
        height = short_side
        width = short_side * w / h
    else:
        width = short_side
        height = short_side * h / w
    r = lambda v: int(round(v / 32) * 32)
    return r(width), r(height)


def frame_count(seconds: float, fps: int) -> int:
    """LTX and Wan both want 8n+1 / 4n+1 style counts; 8n+1 satisfies both."""
    n = max(1, round(seconds * fps / 8))
    return n * 8 + 1


def wait_for_comfy(limit=180):
    start = time.time()
    while time.time() - start < limit:
        try:
            requests.get(f"{COMFY}/system_stats", timeout=2)
            return
        except requests.RequestException:
            time.sleep(1)
    raise RuntimeError("ComfyUI did not start")


def fill(template: str, values: dict) -> dict:
    """Templates are ComfyUI API-format JSON with {{PLACEHOLDER}} tokens."""
    for k, v in values.items():
        token = "{{" + k + "}}"
        if isinstance(v, str):
            template = template.replace(token, json.dumps(v)[1:-1])
        else:
            template = template.replace(f'"{token}"', json.dumps(v)).replace(token, str(v))
    return json.loads(template)


def download_image(url: str) -> str:
    name = f"ref_{uuid.uuid4().hex}.png"
    COMFY_INPUT.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(url, timeout=60) as r, open(COMFY_INPUT / name, "wb") as f:
        f.write(r.read())
    return name


def run_workflow(graph: dict) -> Path:
    client_id = uuid.uuid4().hex
    r = requests.post(f"{COMFY}/prompt", json={"prompt": graph, "client_id": client_id}, timeout=30)
    r.raise_for_status()
    prompt_id = r.json()["prompt_id"]
    start = time.time()
    while time.time() - start < TIMEOUT:
        h = requests.get(f"{COMFY}/history/{prompt_id}", timeout=10).json()
        if prompt_id in h:
            entry = h[prompt_id]
            status = entry.get("status", {})
            if status.get("status_str") == "error":
                raise RuntimeError(f"ComfyUI error: {json.dumps(status)[:800]}")
            for node in entry.get("outputs", {}).values():
                for key in ("gifs", "videos", "images"):
                    for f in node.get(key, []):
                        p = COMFY_OUTPUT / f.get("subfolder", "") / f["filename"]
                        if p.suffix.lower() in (".mp4", ".webm", ".mov"):
                            return p
            if status.get("completed"):
                raise RuntimeError("Workflow finished without a video output")
        time.sleep(2)
    raise TimeoutError("Render timed out")


def probe(path: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height,nb_frames,r_frame_rate:format=duration", "-of", "json", str(path)],
        capture_output=True, text=True, check=True,
    )
    d = json.loads(out.stdout)
    s = d["streams"][0]
    return {"width": s["width"], "height": s["height"], "duration": float(d["format"]["duration"])}


def handler(job):
    t0 = time.time()
    inp = job["input"]
    wait_for_comfy()

    seconds = float(inp.get("seconds", 5))
    fps = int(inp.get("fps", 24))
    width, height = dims(inp.get("aspect", "16:9"), int(inp.get("resolution", 720)))
    seed = int(inp.get("seed") or random.randint(1, 2**31 - 1))

    values = {
        "PROMPT": inp["prompt"],
        "NEGATIVE": inp.get("negative", "blurry, distorted faces, extra limbs, watermark, text"),
        "WIDTH": width, "HEIGHT": height,
        "FRAMES": frame_count(seconds, fps), "FPS": fps, "SEED": seed,
        "PREFIX": f"clip_{job['id']}",
    }
    name = inp.get("workflow", "ltx25_t2v")
    if inp.get("image_url"):
        values["IMAGE"] = download_image(inp["image_url"])
        name = inp.get("workflow", "ltx25_i2v")

    template = (WORKFLOWS / f"{name}.json").read_text()
    video = run_workflow(fill(template, values))
    meta = probe(video)

    if inp.get("upload_url"):
        with open(video, "rb") as f:
            headers = {"Content-Type": "video/mp4", **inp.get("upload_headers", {})}
            requests.put(inp["upload_url"], data=f, headers=headers, timeout=300).raise_for_status()

    size = video.stat().st_size
    video.unlink(missing_ok=True)
    return {
        "ok": True, "workflow": name, "seed": seed, "fps": fps,
        "width": meta["width"], "height": meta["height"], "seconds": meta["duration"],
        "bytes": size, "gpu_seconds": round(time.time() - t0, 1),
    }


if __name__ == "__main__":
    runpod.serverless.start({"handler": handler})
