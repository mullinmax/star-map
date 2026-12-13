ARG PYTHON_IMAGE=python:3.13-slim
ARG NODE_IMAGE=node:22-slim

# Build the browser client on the build machine's native platform.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS client
WORKDIR /client
COPY client/package.json client/package-lock.json ./
RUN npm ci
COPY client/ ./
RUN npm run build

FROM ${PYTHON_IMAGE}
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 STARMAP_DB=/data/db STARMAP_STATIC=/app/static
WORKDIR /app
COPY server/requirements.txt .
RUN pip install -r requirements.txt
COPY server/app.py .
COPY --from=client /client/dist ./static

RUN useradd --uid 1000 starmap
USER starmap
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/health')"
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080", "--proxy-headers", "--forwarded-allow-ips", "*"]
