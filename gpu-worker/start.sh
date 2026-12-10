#!/usr/bin/env bash
set -euo pipefail
# Start ComfyUI in the background, then the RunPod handler.
cd /comfyui
python main.py --listen 127.0.0.1 --port 8188 --disable-auto-launch --disable-metadata &
cd /worker
exec python handler.py
