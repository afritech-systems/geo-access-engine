# CPU worker for stitching scenes and making download renditions.
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /worker/requirements.txt
RUN pip install --no-cache-dir -r /worker/requirements.txt
COPY handler.py /worker/handler.py
WORKDIR /worker
CMD ["python", "-u", "handler.py"]
