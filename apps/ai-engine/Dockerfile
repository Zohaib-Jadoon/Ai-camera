FROM python:3.12-slim AS builder
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential \
    && rm -rf /var/lib/apt/lists/*
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
COPY apps/ai-engine/requirements.txt .
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r requirements.txt

FROM python:3.12-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 libglib2.0-0 ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /opt/venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
ENV PYTHONUNBUFFERED=1
COPY apps/ai-engine/src ./src
COPY apps/ai-engine/scripts ./scripts
RUN useradd --create-home engine \
    && mkdir -p /app/models /app/training_data /app/snapshots \
    && chown -R engine:engine /app
USER engine
# Connects outbound to BACKEND_WS_URL via Socket.IO; launcher holds local lifecycle port 8000.
EXPOSE 8000
CMD ["python", "-X", "utf8", "-m", "src.launcher"]
