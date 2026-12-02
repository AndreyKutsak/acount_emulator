"""
Черга запитів до DeepSeek через розширення Chrome «DeepSeek чат» (папка extension/).

Модель DeepSeek (deepseek-chat / deepseek-reasoner / deepseek-expert) - це не API з ключем, а веб-версія
chat.deepseek.com з акаунта користувача: запит виконує розширення (токен сесії + PoW у воркері браузера).
Тому агент (окремий процес) не може викликати її напряму:

    агент (local_llm.deepseek_chat) --POST /deepseek/chat--> міст (цей модуль, у процесі моста)
    розширення (offscreen-сторінка) --GET /deepseek/next (довгий опит)--> бере запит, виконує
    розширення --POST /deepseek/result/{id}--> міст віддає текст агенту

Черга живе в процесі моста (він один і довгоживучий), роутер підключає bridge.py.
Захист: усі шляхи вимагають заголовок X-DeepSeek-Relay: 1. Сторінка в браузері не може його додати
без CORS-preflight, який міст не дозволяє, тож чужий сайт не витратить акаунт DeepSeek через localhost.
"""
from __future__ import annotations

import queue
import threading
import time
import uuid
from typing import Any, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel

POLL_WAIT = 20.0        # с: скільки /deepseek/next тримає з'єднання, поки немає запиту
CONNECTED_TTL = 35.0    # с: розширення «живе», якщо опитувало міст не раніше
DEFAULT_TIMEOUT = 300.0  # с: скільки агент чекає відповідь (режим мислення - довго)
HEADER = "X-DeepSeek-Relay"


class RelayError(RuntimeError):
    pass


class Relay:
    def __init__(self) -> None:
        self._jobs: "queue.Queue[dict[str, Any]]" = queue.Queue()
        self._pending: dict[str, dict[str, Any]] = {}     # id -> {"event", "text", "error"}
        self._taken: set[str] = set()                     # видані розширенню, але ще без відповіді
        self._lock = threading.Lock()
        self._last_poll = 0.0

    def connected(self) -> bool:
        """Розширення опитує міст або саме виконує запит (тоді воно не опитує, поки не завершить)."""
        with self._lock:
            return bool(self._taken) or time.monotonic() - self._last_poll < CONNECTED_TTL

    def submit(self, prompt: str, model: str, timeout: float = DEFAULT_TIMEOUT) -> str:
        """Ставить запит у чергу й чекає відповідь (блокує потік). RelayError - з поясненням для користувача."""
        if not self.connected():
            raise RelayError("розширення «DeepSeek чат» не підключене: відкрийте Chrome із розширенням, "
                             "увійдіть на chat.deepseek.com і перевірте, що міст запущено")
        job = {"id": uuid.uuid4().hex, "prompt": prompt, "model": model}
        slot: dict[str, Any] = {"event": threading.Event(), "text": None, "error": None}
        with self._lock:
            self._pending[job["id"]] = slot
        self._jobs.put(job)
        try:
            if not slot["event"].wait(timeout):
                raise RelayError(f"DeepSeek не відповів за {int(timeout)} с")
        finally:
            with self._lock:                  # запит, що встиг зависнути в черзі, розширення вже не візьме
                self._pending.pop(job["id"], None)
                self._taken.discard(job["id"])
        if slot["error"]:
            raise RelayError(slot["error"])
        return slot["text"] or ""

    def next_job(self, wait: float = POLL_WAIT) -> Optional[dict[str, Any]]:
        deadline = time.monotonic() + wait
        while True:
            with self._lock:
                self._last_poll = time.monotonic()
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            try:
                job = self._jobs.get(timeout=min(left, 1.0))
            except queue.Empty:
                continue
            with self._lock:
                if job["id"] not in self._pending:        # агент уже не чекає (таймаут)
                    continue
                self._taken.add(job["id"])
                self._last_poll = time.monotonic()
            return job

    def finish(self, job_id: str, text: Optional[str], error: Optional[str]) -> bool:
        with self._lock:
            slot = self._pending.get(job_id)
            self._taken.discard(job_id)
        if not slot:
            return False
        slot["text"], slot["error"] = text, error
        slot["event"].set()
        return True


RELAY = Relay()

# ------------------------------------------------------------------ HTTP ----
def _guard(x_deepseek_relay: Optional[str] = Header(None, alias=HEADER)) -> None:
    if x_deepseek_relay != "1":
        raise HTTPException(403, f"потрібен заголовок {HEADER}: 1")


router = APIRouter(prefix="/deepseek", dependencies=[Depends(_guard)])


class ChatReq(BaseModel):
    prompt: str
    model: str = "deepseek-chat"
    timeout: float = DEFAULT_TIMEOUT


class ResultReq(BaseModel):
    text: Optional[str] = None
    error: Optional[str] = None


@router.get("/status")
def status() -> dict[str, Any]:
    return {"connected": RELAY.connected()}


@router.post("/chat")
def chat(req: ChatReq) -> dict[str, str]:
    """Для агентів: відповідь DeepSeek на prompt (чекає, поки розширення виконає запит)."""
    try:
        return {"text": RELAY.submit(req.prompt, req.model, min(max(req.timeout, 5.0), 900.0))}
    except RelayError as exc:
        raise HTTPException(503, str(exc)) from exc


@router.get("/next")
def next_job() -> Any:
    """Для розширення: довгий опит. 204 - запитів немає, опитати знову."""
    job = RELAY.next_job()
    return job if job else Response(status_code=204)


@router.post("/result/{job_id}")
def result(job_id: str, req: ResultReq) -> dict[str, bool]:
    return {"accepted": RELAY.finish(job_id, req.text, req.error or (None if req.text is not None else "порожня відповідь"))}
