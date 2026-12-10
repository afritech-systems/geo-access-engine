# Workflow templates

Each file is a ComfyUI workflow exported in **API format** (ComfyUI menu: Workflow > Export (API)).
Start from ComfyUI's built-in templates (Workflow > Browse Templates > Video), so node names
match the installed ComfyUI version, then replace the literal values with these tokens:

| Token | Where |
|---|---|
| `{{PROMPT}}` | positive text prompt |
| `{{NEGATIVE}}` | negative text prompt |
| `{{WIDTH}}` `{{HEIGHT}}` | latent / video size node |
| `{{FRAMES}}` | length / frame count |
| `{{FPS}}` | frame rate on the video-combine / save node |
| `{{SEED}}` | sampler noise seed |
| `{{IMAGE}}` | LoadImage filename (image-to-video templates only) |
| `{{PREFIX}}` | filename_prefix on the save node |

Numeric tokens must replace the whole JSON value, e.g. `"width": "{{WIDTH}}"`.
The save node must write MP4 (H.264).

Files the handler expects:
- `ltx25_t2v.json`  LTX-2.5 text-to-video (with audio)
- `ltx25_i2v.json`  LTX-2.5 image-to-video from a keyframe / character portrait
- `wan22_t2v.json`, `wan22_i2v.json`  Wan 2.2 fallback

These get exported during the GPU spike, on a RunPod pod with the real weights loaded,
rather than written by hand, so they match the exact node versions.
