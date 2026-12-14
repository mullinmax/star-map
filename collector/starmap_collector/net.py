"""HTTP helpers: resilient downloads and a minimal IVOA TAP client."""

from __future__ import annotations

import io
import re
import threading
from html import unescape
import logging
import time
import xml.etree.ElementTree as ET
from pathlib import Path

import pandas as pd
import requests

log = logging.getLogger(__name__)

USER_AGENT = "star-map-collector/1.0 (+https://github.com/mullinmax/star-map)"


def _page_text(html: str) -> str:
    """Readable text of an HTML error page (servlet containers put the reason in <body>)."""
    text = re.sub(r"(?is)<(style|script|head)\b.*?</\1>", " ", html)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    return " ".join(unescape(text).split())


def brief(text: str, limit: int = 200) -> str:
    """One short log-friendly line for a server response (HTML pages reduced to title and text)."""
    if "<" in text[:200] and re.search(r"(?i)<(!doctype|html)", text[:500]):
        m = re.search(r"(?is)<title[^>]*>(.*?)</title>", text)
        title = " ".join(unescape(m.group(1)).split()) if m else ""
        text = f"web page: {title}" if title else _page_text(text)
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 3] + "..."


UWS_PHASES = {"PENDING", "QUEUED", "EXECUTING", "COMPLETED", "ERROR", "ABORTED", "HELD", "SUSPENDED", "ARCHIVED", "UNKNOWN"}


class ArchiveUnavailable(RuntimeError):
    """The service answered with something other than TAP (a maintenance page, a proxy error)."""


class TapTimeout(Exception):
    """The TAP service stopped a job at its execution time limit; a smaller query may pass."""


def session() -> requests.Session:
    s = requests.Session()
    s.headers["User-Agent"] = USER_AGENT
    return s


def retry(fn, attempts: int = 5, base_delay: float = 5.0):
    for i in range(attempts):
        try:
            return fn()
        except (requests.RequestException, TimeoutError, RuntimeError) as exc:
            if i == attempts - 1:
                raise
            delay = base_delay * (2**i)
            if isinstance(exc, ArchiveUnavailable):
                delay = max(delay, 300)  # maintenance usually lasts a while; don't hammer it
            log.warning("request failed (%s), retrying in %.0fs", brief(str(exc), 300), delay)
            time.sleep(delay)


def download(url: str, dest: Path, sess: requests.Session | None = None) -> Path:
    """Download to ``dest`` atomically, resuming a partial file when the server allows it."""
    sess = sess or session()
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")

    def _go():
        headers = {}
        mode = "wb"
        if part.exists():
            headers["Range"] = f"bytes={part.stat().st_size}-"
            mode = "ab"
        with sess.get(url, stream=True, timeout=120, headers=headers) as r:
            if r.status_code == 416:  # already complete
                return
            r.raise_for_status()
            if mode == "ab" and r.status_code != 206:
                mode = "wb"
            with open(part, mode) as f:
                for chunk in r.iter_content(chunk_size=1 << 20):
                    f.write(chunk)

    retry(_go)
    part.replace(dest)
    return dest


class Tap:
    """Just enough of the TAP protocol for synchronous and asynchronous ADQL queries."""

    def __init__(self, base_url: str, sess: requests.Session | None = None, pause: float = 0.0):
        self.base = base_url.rstrip("/")
        self.sess = sess or session()
        # Jobs still executing after this long are dropped and split by the caller.
        self.exec_limit = 20 * 60
        # Minimum gap between submitting async jobs (shared by all threads using this client).
        self.pause = pause
        self._next_submit = 0.0
        self._lock = threading.Lock()

    def _wait_turn(self) -> None:
        if self.pause <= 0:
            return
        with self._lock:
            now = time.monotonic()
            wait = self._next_submit - now
            self._next_submit = max(now, self._next_submit) + self.pause
        if wait > 0:
            time.sleep(wait)

    def login(self, user: str, password: str) -> bool:
        """Sign in (ESA Gaia archive style), which raises the per job time and row limits."""
        try:
            # The login lives next to the TAP endpoint: .../tap-server/login, not .../tap-server/tap/login.
            root = self.base[: -len("/tap")] if self.base.endswith("/tap") else self.base
            r = self.sess.post(
                f"{root}/login",
                data={"username": user, "password": password},
                headers={"Accept": "text/plain"},
                timeout=60,
            )
            ok = r.status_code < 400
        except requests.RequestException as exc:
            log.warning("TAP login failed: %s", exc)
            return False
        if not ok:
            detail = _page_text(r.text)[:600]
            log.warning(
                "TAP login failed: HTTP %d %s: %s (user %r, password of %d characters)",
                r.status_code, r.reason, detail, user, len(password),
            )
        return ok

    def sync(self, adql: str, timeout: int = 600) -> pd.DataFrame:
        def _go():
            r = self.sess.post(
                f"{self.base}/sync",
                data={"REQUEST": "doQuery", "LANG": "ADQL", "FORMAT": "csv", "QUERY": adql},
                timeout=timeout,
            )
            r.raise_for_status()
            return pd.read_csv(io.StringIO(r.text), low_memory=False)

        return retry(_go)

    def run_async(
        self, adql: str, poll: float = 5.0, max_wait: float = 3 * 3600, maxrec: int | None = None
    ) -> pd.DataFrame:
        def _go():
            self._wait_turn()
            data = {"REQUEST": "doQuery", "LANG": "ADQL", "FORMAT": "csv", "PHASE": "RUN", "QUERY": adql}
            if maxrec:
                data["MAXREC"] = str(maxrec)
            r = self.sess.post(
                f"{self.base}/async",
                data=data,
                timeout=120,
                allow_redirects=False,
            )
            if r.status_code not in (200, 303):
                if r.status_code >= 500 or "html" in r.headers.get("Content-Type", ""):
                    raise ArchiveUnavailable(f"HTTP {r.status_code}: {brief(r.text)}")
                r.raise_for_status()
            if not r.headers.get("Location") and "/async/" not in r.url:
                # No job was created; typically a maintenance page served with status 200.
                raise ArchiveUnavailable(f"no job created: {brief(r.text)}")
            job_url = r.headers.get("Location") or r.url
            if not job_url.startswith("http"):
                job_url = f"{self.base}/async/{job_url.rsplit('/', 1)[-1]}"
            try:
                start = time.time()
                running_since = None
                last_note = start
                delay = poll
                while True:
                    raw_phase = self.sess.get(f"{job_url}/phase", timeout=60).text.strip()
                    phase = raw_phase.upper()
                    if phase not in UWS_PHASES:
                        raise ArchiveUnavailable(f"unexpected job status: {brief(raw_phase)}")
                    if phase == "COMPLETED":
                        break
                    if phase in ("ERROR", "ABORTED"):
                        detail = self._error(job_url)
                        if "execution time" in detail.lower():
                            # Not retried as is: the caller splits the query instead.
                            raise TapTimeout(detail)
                        raise RuntimeError(f"TAP job {phase}: {detail}")
                    now = time.time()
                    if phase == "EXECUTING" and running_since is None:
                        running_since = now
                    if running_since is not None and now - running_since > self.exec_limit:
                        # Our own limit: a job this slow is better split than waited on.
                        raise TapTimeout(f"job still executing after {self.exec_limit / 60:.0f} min")
                    if now - start > max_wait:
                        raise TimeoutError(f"TAP job did not finish in {max_wait / 3600:.1f} h ({phase})")
                    if now - last_note > 300:
                        last_note = now
                        log.info("TAP job %s: %s for %.0f min", job_url.rsplit("/", 1)[-1], phase, (now - start) / 60)
                    time.sleep(delay)
                    delay = min(delay * 1.5, 60)
                return self._download_csv(f"{job_url}/results/result")
            finally:
                # Always remove the job (finished, failed or abandoned) so nothing piles up
                # in the account's job list or its 20 GB results quota.
                try:
                    self.sess.delete(job_url, timeout=30)
                except requests.RequestException:
                    pass

        return retry(_go, attempts=4, base_delay=30)

    def _download_csv(self, url: str, deadline_s: float = 1800) -> pd.DataFrame:
        """Fetch a result, giving up if the whole transfer takes longer than ``deadline_s``."""
        start = time.time()
        buf = io.BytesIO()
        with self.sess.get(url, timeout=120, stream=True) as res:
            res.raise_for_status()
            for chunk in res.iter_content(chunk_size=1 << 20):
                buf.write(chunk)
                if time.time() - start > deadline_s:
                    raise TimeoutError(f"result download took over {deadline_s / 60:.0f} min")
        buf.seek(0)
        return pd.read_csv(buf, low_memory=False)

    def _error(self, job_url: str) -> str:
        try:
            text = self.sess.get(f"{job_url}/error", timeout=60).text
            try:
                root = ET.fromstring(text)
                return brief(" ".join(t.strip() for t in root.itertext() if t.strip()), 500)
            except ET.ParseError:
                return brief(text, 500)
        except requests.RequestException as exc:
            return str(exc)
