ARG PYTHON_IMAGE=python:3.13-slim
FROM ${PYTHON_IMAGE}

ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 STARMAP_DATA=/data
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY starmap_collector ./starmap_collector

RUN useradd --uid 1000 --create-home starmap && mkdir -p /data && chown starmap /data
USER starmap
VOLUME /data

# "run" fetches stale sources then builds; set STARMAP_SCHEDULE_HOURS to keep it running.
ENTRYPOINT ["python", "-m", "starmap_collector"]
CMD ["run"]
