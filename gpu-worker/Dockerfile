# GPU worker: ComfyUI + RunPod handler. Model weights live on a RunPod network volume
# mounted at /runpod-volume, so the image stays small and cold starts don't re-download.
FROM nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04

ARG COMFYUI_REF=master
ENV DEBIAN_FRONTEND=noninteractive PIP_NO_CACHE_DIR=1 PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-venv python3-pip git ffmpeg libgl1 libglib2.0-0 curl \
    && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /venv
ENV PATH=/venv/bin:$PATH

RUN git clone https://github.com/comfyanonymous/ComfyUI /comfyui \
    && cd /comfyui && git checkout ${COMFYUI_REF} \
    && pip install torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu128 \
    && pip install -r requirements.txt

# Video helper nodes (VHS_VideoCombine etc.). LTX and Wan nodes ship in ComfyUI core.
RUN git clone https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite /comfyui/custom_nodes/ComfyUI-VideoHelperSuite \
    && pip install -r /comfyui/custom_nodes/ComfyUI-VideoHelperSuite/requirements.txt

COPY requirements.txt /worker/requirements.txt
RUN pip install -r /worker/requirements.txt

COPY extra_model_paths.yaml /comfyui/extra_model_paths.yaml
COPY handler.py start.sh /worker/
COPY workflows /worker/workflows
RUN chmod +x /worker/start.sh

CMD ["/worker/start.sh"]
