"""
Фоновий запуск mobile_agent.py (mobile-use + Ollama) з моста.

Агент працює в ОКРЕМОМУ venv (.venv-mobileuse) як підпроцес: завдання триває
хвилини, тож міст не блокується, а вивід агента збирається в журнал, який панель
опитує. Один агент на пристрій; ексклюзивність із поведінками (flows) забезпечує
міст через спільний лок пристрою.
"""
from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable, Optional

HERE = Path(__file__).parent
SCRIPT = HERE / "mobile_agent.py"
VENV_PY = HERE / ".venv-mobileuse" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
LOG_LINES = 300

_lock = threading.Lock()
_jobs: dict[str, "Job"] = {}          # serial -> останній/поточний запуск


class Job:
    def __init__(self, serial: str, goal: str, steps: int, model: Optional[str]) -> None:
        self.serial, self.goal, self.steps, self.model = serial, goal, steps, model
        self.started = time.time()
        self.finished: Optional[float] = None
        self.returncode: Optional[int] = None
        self.stopped = False
        self.log: deque[str] = deque(maxlen=LOG_LINES)
        self.proc: Optional[subprocess.Popen] = None

    @property
    def running(self) -> bool:
        return self.returncode is None

    def view(self, tail: int = 80) -> dict[str, Any]:
        return {
            "serial": self.serial, "goal": self.goal, "steps": self.steps, "model": self.model,
            "running": self.running, "returncode": self.returncode, "stopped": self.stopped,
            "started": self.started, "finished": self.finished,
            "elapsed": round((self.finished or time.time()) - self.started, 1),
            "log": list(self.log)[-tail:],
        }


def available() -> Optional[str]:
    """None, якщо все готове; інакше — що саме відсутнє."""
    if not VENV_PY.exists():
        return ("не знайдено .venv-mobileuse: python -m venv .venv-mobileuse && "
                ".venv-mobileuse\\Scripts\\pip install -r requirements-mobileuse.txt")
    if not SCRIPT.exists():
        return "не знайдено mobile_agent.py"
    return None


def start(serial: str, goal: str, steps: int, model: Optional[str] = None,
          on_done: Optional[Callable[[], None]] = None, cmd: Optional[list[str]] = None) -> Job:
    """Запустити агента. `cmd` — лише для тестів. on_done викликається, коли процес завершився."""
    goal = (goal or "").strip()
    if not goal:
        raise ValueError("goal обов'язковий")
    steps = max(1, min(int(steps), 60))
    job = Job(serial, goal, steps, model)
    env = {**os.environ, "ANDROID_SERIAL": serial, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
    if model:
        env["MOBILEUSE_MODEL"] = model
    argv = cmd or [str(VENV_PY), "-u", str(SCRIPT), goal, "--steps", str(steps)]
    with _lock:
        prev = _jobs.get(serial)
        if prev and prev.running:
            raise RuntimeError("агент на цьому пристрої вже працює")
        job.proc = subprocess.Popen(argv, cwd=str(HERE), env=env, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True, encoding="utf-8",
                                    errors="replace")
        _jobs[serial] = job

    def pump() -> None:
        try:
            assert job.proc and job.proc.stdout
            for line in job.proc.stdout:
                job.log.append(line.rstrip())
            job.proc.wait()
        finally:
            job.returncode = job.proc.returncode if job.proc else -1
            job.finished = time.time()
            if on_done:
                on_done()

    threading.Thread(target=pump, daemon=True, name=f"agent-{serial}").start()
    return job


def status(serial: str) -> Optional[dict[str, Any]]:
    with _lock:
        job = _jobs.get(serial)
    return job.view() if job else None


def stop(serial: str) -> bool:
    with _lock:
        job = _jobs.get(serial)
    if not job or not job.running or not job.proc:
        return False
    job.stopped = True
    job.proc.terminate()
    try:
        job.proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        job.proc.kill()
    return True
