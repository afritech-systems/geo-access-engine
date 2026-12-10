"""RunPod Serverless (CPU) handler for assembly and downloads.

op = "stitch": join scene clips into one master video.
  clips:        list of signed GET urls, in scene order
  aspect:       "9:16" | "16:9" | "1:1"
  resolution:   short side of the master (default 1080)
  fps:          default 24
  music_url:    optional background music, mixed under clip audio
  subtitles_srt: optional SRT text, burned in when burn_subtitles is true
  burn_subtitles: bool
  upload_url:   presigned PUT for the master mp4
  poster_upload_url: optional presigned PUT for a JPEG poster frame

op = "export": make a download rendition from the master.
  source_url:   signed GET url of the master
  resolution:   480 | 720 | 1080
  format:       "mp4" | "webm" | "mov" | "gif"
  upload_url:   presigned PUT

Output: {"ok": true, "bytes", "seconds", "width", "height"}
"""
import json
import os
import subprocess
import tempfile
import urllib.request
from pathlib import Path

import requests
import runpod

ASPECTS = {"9:16": (9, 16), "16:9": (16, 9), "1:1": (1, 1)}
FORMATS = {
    "mp4": (["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart"], "video/mp4"),
    "webm": (["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "32", "-row-mt", "1",
              "-c:a", "libopus", "-b:a", "128k"], "video/webm"),
    "mov": (["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-b:a", "192k"], "video/quicktime"),
}


def size_for(aspect: str, short: int) -> tuple[int, int]:
    w, h = ASPECTS.get(aspect, (16, 9))
    if w >= h:
        return (round(short * w / h / 2) * 2, short)
    return (short, round(short * h / w / 2) * 2)


def fetch(url: str, dest: Path) -> Path:
    with urllib.request.urlopen(url, timeout=300) as r, open(dest, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    return dest


def run(cmd: list[str]):
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(p.stderr[-1500:])


def probe(path: Path) -> dict:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration",
                          "-of", "json", str(path)], capture_output=True, text=True, check=True)
    d = json.loads(out.stdout)
    v = next((s for s in d["streams"] if s["codec_type"] == "video"), {})
    has_audio = any(s["codec_type"] == "audio" for s in d["streams"])
    return {"width": v.get("width"), "height": v.get("height"),
            "seconds": float(d["format"]["duration"]), "audio": has_audio}


def upload(path: Path, url: str, ctype: str):
    with open(path, "rb") as f:
        requests.put(url, data=f, headers={"Content-Type": ctype}, timeout=600).raise_for_status()


def stitch(inp: dict, tmp: Path) -> dict:
    w, h = size_for(inp.get("aspect", "16:9"), int(inp.get("resolution", 1080)))
    fps = int(inp.get("fps", 24))
    # Normalize every clip to the same size, fps and audio layout so concat is clean.
    # Clips without audio (e.g. Wan) get a silent track.
    norm = []
    for i, url in enumerate(inp["clips"]):
        src = fetch(url, tmp / f"in{i}.mp4")
        info = probe(src)
        out = tmp / f"n{i}.mp4"
        cmd = ["ffmpeg", "-y", "-i", str(src)]
        if not info["audio"]:
            cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-shortest"]
        cmd += ["-vf", f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,fps={fps},setsar=1",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-ar", "48000", "-ac", "2", str(out)]
        run(cmd)
        norm.append(out)

    listing = tmp / "list.txt"
    listing.write_text("".join(f"file '{p}'\n" for p in norm))
    joined = tmp / "joined.mp4"
    run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", str(joined)])

    master = tmp / "master.mp4"
    cmd = ["ffmpeg", "-y", "-i", str(joined)]
    vf, af = [], "[0:a]loudnorm=I=-16:TP=-1.5:LRA=11[a]"
    if inp.get("music_url"):
        fetch(inp["music_url"], tmp / "music")
        cmd += ["-stream_loop", "-1", "-i", str(tmp / "music")]
        af = "[1:a]volume=0.18[m];[0:a][m]amix=inputs=2:duration=first:dropout_transition=2,loudnorm=I=-16:TP=-1.5:LRA=11[a]"
    if inp.get("subtitles_srt") and inp.get("burn_subtitles"):
        srt = tmp / "subs.srt"
        srt.write_text(inp["subtitles_srt"])
        vf.append(f"subtitles={srt}:force_style='FontSize=18,Outline=2'")
    filters = af if not vf else f"[0:v]{','.join(vf)}[v];{af}"
    cmd += ["-filter_complex", filters, "-map", "[v]" if vf else "0:v", "-map", "[a]"]
    cmd += FORMATS["mp4"][0] + [str(master)]
    run(cmd)

    upload(master, inp["upload_url"], "video/mp4")
    if inp.get("poster_upload_url"):
        poster = tmp / "poster.jpg"
        run(["ffmpeg", "-y", "-ss", "1", "-i", str(master), "-frames:v", "1", "-q:v", "3", str(poster)])
        upload(poster, inp["poster_upload_url"], "image/jpeg")
    info = probe(master)
    return {"ok": True, "bytes": master.stat().st_size, **{k: info[k] for k in ("seconds", "width", "height")}}


def export(inp: dict, tmp: Path) -> dict:
    src = fetch(inp["source_url"], tmp / "src.mp4")
    res = int(inp.get("resolution", 1080))
    fmt = inp.get("format", "mp4")
    info = probe(src)
    portrait = info["height"] > info["width"]
    scale = f"scale={res}:-2" if portrait else f"scale=-2:{res}"
    if fmt == "gif":
        out = tmp / "out.gif"
        gw = min(res, 480)
        run(["ffmpeg", "-y", "-t", str(min(info["seconds"], 15)), "-i", str(src), "-vf",
             f"fps=12,scale={gw}:-2:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse", str(out)])
        ctype = "image/gif"
    else:
        args, ctype = FORMATS[fmt]
        out = tmp / f"out.{fmt}"
        run(["ffmpeg", "-y", "-i", str(src), "-vf", scale] + args + [str(out)])
    upload(out, inp["upload_url"], ctype)
    o = probe(out) if fmt != "gif" else {"seconds": None, "width": None, "height": None}
    return {"ok": True, "bytes": out.stat().st_size, **{k: o[k] for k in ("seconds", "width", "height")}}


def handler(job):
    inp = job["input"]
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        if inp.get("op") == "stitch":
            return stitch(inp, tmp)
        if inp.get("op") == "export":
            return export(inp, tmp)
        raise ValueError("op must be 'stitch' or 'export'")


if __name__ == "__main__":
    runpod.serverless.start({"handler": handler})
