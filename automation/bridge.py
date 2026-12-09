"""
Android automation bridge — HTTP API поверх uiautomator2.

Твій Node-бекенд (або будь-що) керує емулятором через прості HTTP-запити.
Запуск:
    .venv\\Scripts\\python.exe bridge.py            # http://127.0.0.1:8900
    ANDROID_BRIDGE_PORT=8901 ... bridge.py          # інший порт
    ANDROID_SERIAL=emulator-5556 ... bridge.py      # інший пристрій за замовчуванням

Ендпоінти (усі під /):
    GET  /health                      — живий + поточний пристрій
    GET  /devices                     — список adb-пристроїв (готових)
    GET  /devices?details=true        — усі пристрої: тип, модель, екран, блокування, застосунки
    GET  /device/check?serial=…       — чи пристрій готовий (авторизований, Threads встановлено)
    GET  /info                        — інфо про пристрій
    POST /app/install  {source}       — встановити APK (локальний шлях або http-URL)
    POST /media/upload?filename=…     — завантажити фото/відео з браузера в галерею пристрою
    POST /media/push   {source}       — скопіювати фото/відео з локального шляху в галерею пристрою
    POST /app/start    {package}      — запустити застосунок
    POST /app/stop     {package}      — зупинити застосунок
    GET  /app/current                 — який застосунок на передньому плані
    GET  /apps?third_party=true       — список застосунків
    POST /tap_text     {text}         — натиснути елемент за видимим текстом
    POST /tap          {x, y}         — тап по координатах
    POST /type         {text, resource_id?} — ввести текст (у поле за id або активне)
    POST /press        {key}          — апаратна клавіша (home/back/enter/…)
    POST /swipe        {direction}    — свайп up/down/left/right
    POST /behavior/threads-post   {text, publish?} — пост у Threads
    POST /behavior/threads-metrics {serial?}       — метрики останніх дописів
    POST /workflow/record/start {name} — почати запис дій (tap/type/press/swipe/app_start)
    POST /workflow/record/stop        — зупинити й зберегти у workflows/<name>.json
    GET  /workflows, GET|PUT|DELETE /workflows/{name} — список / перегляд / правка сценарію
    POST /workflow/play {name, vars, watch_seconds} — відтворити (паузи 0.5-3 с, випадкові
                                        точки тапів у межах елемента) + правила «елемент → дія»
                                        (див. workflow.py: вставка даних, set_status, add_account)
    POST /agent/run {goal, steps?, model?} — AI-агент (Claude Haiku, DeepSeek через розширення Chrome або Colibrì) виконує завдання природною мовою
    /deepseek/* — черга запитів до DeepSeek для розширення Chrome (див. deepseek_relay.py)
    GET  /agent/status, POST /agent/stop   — журнал і зупинка агента
    GET  /screenshot                  — PNG поточного екрана
    GET  /hierarchy                   — XML усього UI-дерева
    GET  /browser, /browser/*         — браузери ManyFaces (Chromium): трансляція, керування, агент
                                        (див. browser_bridge.py)
"""
from __future__ import annotations

import io
import logging
import os
import re
import shutil
import tempfile
import threading
import time
from typing import Any, Optional

import uiautomator2 as u2
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response
from starlette.concurrency import run_in_threadpool
from pathlib import Path as _Path
from pydantic import BaseModel

import flows  # готові поведінки (threads_post, ...)
import workflow  # запис/відтворення дій і правила «з'явився елемент -> дія»
import agent_runner  # AI-агент (Claude Haiku або Colibrì), фоновий підпроцес
import deepseek_relay  # черга запитів до DeepSeek через розширення Chrome (/deepseek/*)
import device_profile  # профіль маскування пристрою (Шар A/Б)
import browser_bridge  # браузери ManyFaces (Chromium через CDP): /browser/*

DEFAULT_SERIAL = os.environ.get("ANDROID_SERIAL", "emulator-5554")
HOST = os.environ.get("ANDROID_BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("ANDROID_BRIDGE_PORT", "8900"))

app = FastAPI(title="Android automation bridge")
app.include_router(deepseek_relay.router)
app.include_router(browser_bridge.router)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s [%(name)s] %(message)s")
log = logging.getLogger("bridge")
# Опитування панелі — шум; логуємо їх лише коли щось пішло не так.
_QUIET_PATHS = {"/health", "/screenshot", "/hierarchy", "/devices", "/app/current",
                "/browser/screenshot", "/browser/info", "/browser/sessions", "/browser/agent/status"}


@app.middleware("http")
async def _log_requests(request, call_next):
    t0 = time.monotonic()
    try:
        resp = await call_next(request)
    except Exception:
        log.exception("%s %s crashed", request.method, request.url.path)
        raise
    ms = (time.monotonic() - t0) * 1000
    if resp.status_code >= 400 or request.url.path not in _QUIET_PATHS:
        log.info("%s %s %s -> %s (%.0f ms)", request.method, request.url.path,
                 request.url.query, resp.status_code, ms)
    return resp

# Один підключений пристрій на serial, щоб не перепідключатись на кожен запит.
_devices: dict[str, u2.Device] = {}
# Лок ОКРЕМО на кожен serial, а не один спільний: якщо підключення до одного
# пристрою зависло (наприклад, adb намагається знайти вже неіснуючий серіал і
# довго ретраїть зсередини uiautomator2), запити до ІНШОГО серіала/пристрою не
# мають через це стояти в черзі.
_locks_guard = threading.Lock()
_serial_locks: dict[str, threading.Lock] = {}


def _lock_for(serial: str) -> threading.Lock:
    with _locks_guard:
        lk = _serial_locks.get(serial)
        if lk is None:
            lk = _serial_locks[serial] = threading.Lock()
        return lk


def _serial_present(serial: str) -> bool:
    """Швидка перевірка в `adb devices`, без ретраїв uiautomator2."""
    import adbutils

    try:
        return any(d.serial == serial for d in adbutils.adb.device_list())
    except Exception:  # noqa: BLE001
        return False


def default_serial() -> str:
    """Пристрій для запитів без ?serial= (панель, агент, сценарії).

    ANDROID_SERIAL (за замовчуванням emulator-5554), якщо він є в adb. Інакше,
    коли підключено рівно один пристрій (наприклад, фізичний телефон по USB), -
    він: панель не повинна показувати порожній екран лише тому, що емулятор
    вимкнено. Кілька пристроїв без емулятора за замовчуванням - не вгадуємо.
    """
    import adbutils

    try:
        serials = [d.serial for d in adbutils.adb.device_list()]
    except Exception:  # noqa: BLE001
        return DEFAULT_SERIAL
    if DEFAULT_SERIAL in serials or len(serials) != 1:
        return DEFAULT_SERIAL
    return serials[0]


def dev(serial: Optional[str] = None) -> u2.Device:
    """Повернути (за потреби — створити) підключення до пристрою.

    Кешований u2.Device прив'язаний до HTTP-сесії atx-agent КОНКРЕТНОГО
    процесу емулятора. Серіал (emulator-5554) переживає перезапуск AVD, а
    агент на новому процесі — ні: стара сесія висить мертвим кешем і будь-який
    RPC-виклик (dump_hierarchy, клік, ...) валиться з "Remote end closed
    connection without response". Тому перед тим як повернути кеш, дешево
    перевіряємо, що агент ще живий, і якщо ні — викидаємо кеш і підключаємось
    заново.

    Якщо серіала взагалі немає в `adb devices` — одразу 503, а не чекаємо, бо
    u2.connect()/Device.__init__ усередині ретраять і можуть зависати на
    десятки секунд (і тримати лок) замість швидкого фейла.
    """
    s = serial or default_serial()
    with _lock_for(s):
        d = _devices.get(s)
        if d is not None:
            try:
                d.info  # noqa: B018 - свідомий health-check через RPC
            except Exception:  # noqa: BLE001
                _devices.pop(s, None)
                d = None
        if d is None:
            if not _serial_present(s):
                raise HTTPException(503, f"device {s} не підключений (adb devices порожній для цього серіала)")
            try:
                d = u2.connect(s)
                d.screen_on()
            except Exception as exc:  # noqa: BLE001
                raise HTTPException(503, f"cannot connect to {s}: {exc}")
            _devices[s] = d
        return d


# ------------------------------------------------------------- models ----
class InstallBody(BaseModel):
    source: str                    # локальний шлях або http(s)-URL до APK
    serial: Optional[str] = None


class PackageBody(BaseModel):
    package: str
    serial: Optional[str] = None


class TapTextBody(BaseModel):
    text: str
    timeout: float = 10
    serial: Optional[str] = None


class TapBody(BaseModel):
    x: int
    y: int
    serial: Optional[str] = None


class TypeBody(BaseModel):
    text: str
    resource_id: Optional[str] = None
    clear: bool = True
    serial: Optional[str] = None


class PressBody(BaseModel):
    key: str = "home"              # home/back/enter/menu/power/recent/volume_up…
    serial: Optional[str] = None


class SwipeBody(BaseModel):
    direction: str = "up"          # up/down/left/right
    serial: Optional[str] = None


# ------------------------------------------------------------- routes ----
_PANEL = _Path(__file__).parent / "panel.html"


@app.get("/")
def panel() -> FileResponse:
    """Візуальна панель керування (no-code): клік-у-тап, кнопки, запуск/встановлення, запис дій."""
    return FileResponse(str(_PANEL))


@app.get("/health")
def health() -> dict[str, Any]:
    serial = default_serial()
    try:
        d = dev(serial)
        return {"ok": True, "serial": serial, "connected": True,
                "current": d.app_current().get("package")}
    except HTTPException:
        return {"ok": True, "serial": serial, "connected": False}


REQUIRED_PACKAGES = [flows.THREADS_PKG]

# Підказки для станів adb, у яких керувати пристроєм ще не можна.
_STATE_HINTS = {
    "unauthorized": "підтвердіть «Дозволити налагодження по USB» на екрані телефона",
    "offline": "пристрій не відповідає — перепідключіть кабель або перезапустіть adb",
    "no permissions": "немає прав на USB-пристрій (драйвер/udev)",
    "authorizing": "очікує підтвердження на телефоні",
}


def _is_emulator(serial: str) -> bool:
    import adbutils

    if serial.startswith("emulator-"):
        return True
    try:
        return adbutils.adb.device(serial).getprop("ro.kernel.qemu") == "1"
    except Exception:  # noqa: BLE001
        return False


def _package_info(ad: Any, pkg: str) -> dict[str, Any]:
    """Чи встановлений застосунок і яка версія (без uiautomator, лише adb shell)."""
    path = ad.shell(f"pm path {pkg}", timeout=10).strip()
    if not path.startswith("package:"):
        return {"package": pkg, "installed": False}
    out = ad.shell(f"dumpsys package {pkg} | grep -m2 -E 'versionName=|versionCode='", timeout=10)
    name = re.search(r"versionName=(\S+)", out)
    code = re.search(r"versionCode=(\d+)", out)
    return {"package": pkg, "installed": True,
            "version": name.group(1) if name else None,
            "versionCode": int(code.group(1)) if code else None}


def _device_details(serial: str, state: str, tags: dict[str, str],
                    packages: list[str]) -> dict[str, Any]:
    """Опис adb-пристрою для панелі: тип, модель, екран, блокування, застосунки."""
    import adbutils

    out: dict[str, Any] = {
        "serial": serial,
        "state": state,
        "emulator": serial.startswith("emulator-"),
        "model": (tags.get("model") or "").replace("_", " ") or None,
        "wifi": ":" in serial,                     # adb connect ip:port
    }
    if state != "device":
        out["ready"] = False
        out["hint"] = _STATE_HINTS.get(state, f"стан adb: {state}")
        return out
    try:
        ad = adbutils.adb.device(serial)
        sep = "@@@"
        raw = ad.shell(
            f"getprop ro.product.manufacturer; echo {sep}; getprop ro.product.model; echo {sep};"
            f" getprop ro.build.version.release; echo {sep}; getprop ro.build.version.sdk; echo {sep};"
            f" getprop ro.kernel.qemu; echo {sep}; wm size; echo {sep};"
            f" dumpsys power | grep -m1 -E 'mWakefulness='; echo {sep}; {flows.KEYGUARD_CMD}",
            timeout=15,
        )
        parts = [p.strip() for p in raw.split(sep)]
        parts += [""] * (8 - len(parts))
        manuf, model, release, sdk, qemu, wm, power, keyguard = parts[:8]
        size = re.search(r"Override size:\s*(\d+)x(\d+)", wm) or re.search(r"(\d+)x(\d+)", wm)
        out.update({
            "manufacturer": manuf or None,
            "model": model or out["model"],
            "android_version": release or None,
            "sdk": int(sdk) if sdk.isdigit() else None,
            "emulator": out["emulator"] or qemu == "1",
            "width": int(size.group(1)) if size else None,
            "height": int(size.group(2)) if size else None,
            "screen_on": ("Awake" in power) if power else None,
            "locked": flows.keyguard_showing(keyguard),
            "apps": [_package_info(ad, p) for p in packages],
        })
        missing = [a["package"] for a in out["apps"] if not a["installed"]]
        out["ready"] = not missing
        if missing:
            out["hint"] = "не встановлено: " + ", ".join(missing)
    except Exception as exc:  # noqa: BLE001
        out["ready"] = False
        out["hint"] = f"не вдалося опитати пристрій: {exc}"
    return out


@app.get("/devices")
def devices(details: bool = False, package: Optional[str] = None) -> dict[str, Any]:
    """Пристрої в adb.

    Без details — лише готові до роботи (стан 'device'), як і раніше (цим
    користується оркестратор). details=true — усі пристрої, включно з
    unauthorized/offline, з моделлю, екраном, блокуванням і наявністю
    потрібних застосунків (package=… додає ще один пакет до перевірки).
    """
    import adbutils

    if not details:
        out = [{"serial": dv.serial, "state": "device"} for dv in adbutils.adb.device_list()]
        return {"devices": out, "default": default_serial()}
    pkgs = REQUIRED_PACKAGES + ([package] if package and package not in REQUIRED_PACKAGES else [])
    out = [_device_details(i.serial, i.state, i.tags, pkgs) for i in adbutils.adb.list(extended=True)]
    return {"devices": out, "default": default_serial(), "required": pkgs}


@app.get("/device/check")
def device_check(serial: str, package: Optional[str] = None) -> dict[str, Any]:
    """Перевірити один пристрій: підключений і авторизований, потрібні
    застосунки встановлені (ready=true — можна запускати сценарії)."""
    import adbutils

    pkgs = REQUIRED_PACKAGES + ([package] if package and package not in REQUIRED_PACKAGES else [])
    for i in adbutils.adb.list(extended=True):
        if i.serial == serial:
            return _device_details(i.serial, i.state, i.tags, pkgs)
    return {"serial": serial, "state": "absent", "ready": False,
            "hint": "пристрою немає в adb — підключіть кабель (або adb connect ip:port для Wi-Fi)"}


@app.get("/info")
def info(serial: Optional[str] = None) -> dict[str, Any]:
    d = dev(serial)
    di = d.device_info
    i = d.info
    return {
        "serial": d.serial,
        "brand": di.get("brand"),
        "model": di.get("model"),
        "android_version": di.get("version"),
        "sdk": di.get("sdk"),
        "arch": di.get("arch"),
        "width": i.get("displayWidth"),
        "height": i.get("displayHeight"),
        "battery": di.get("battery"),
    }


def _install_split_bundle(serial: str, bundle: str) -> None:
    """XAPK/APKS = zip of split APKs -> extract and `adb install-multiple`."""
    import subprocess
    import tempfile
    import zipfile

    import adbutils

    with tempfile.TemporaryDirectory() as tmp:
        with zipfile.ZipFile(bundle) as z:
            names = [n for n in z.namelist() if n.lower().endswith(".apk") and "/" not in n]
            if not names:
                raise RuntimeError("no .apk files in bundle root")
            for n in names:
                z.extract(n, tmp)
        paths = [os.path.join(tmp, n) for n in names]
        cmd = [adbutils.adb_path(), "-s", serial, "install-multiple", "-r", "-d", *paths]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
        if r.returncode != 0 or "Success" not in r.stdout:
            raise RuntimeError((r.stdout + r.stderr).strip())


@app.post("/app/install")
def app_install(body: InstallBody) -> dict[str, Any]:
    d = dev(body.serial)
    try:
        if body.source.lower().endswith((".xapk", ".apks", ".apkm")):
            _install_split_bundle(d.serial, body.source)
        else:
            d.app_install(body.source)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"install failed: {exc}")
    return {"installed": True, "source": body.source}


@app.post("/app/start")
def app_start(body: PackageBody) -> dict[str, Any]:
    d = dev(body.serial)
    d.app_start(body.package, wait=True)
    workflow.record(d, d.serial, "app_start", package=body.package)
    return {"started": body.package, "current": d.app_current()}


@app.post("/app/stop")
def app_stop(body: PackageBody) -> dict[str, Any]:
    d = dev(body.serial)
    d.app_stop(body.package)
    return {"stopped": body.package}


@app.get("/app/current")
def app_current(serial: Optional[str] = None) -> dict[str, Any]:
    return dev(serial).app_current()


@app.get("/apps")
def apps(third_party: bool = True, serial: Optional[str] = None) -> dict[str, Any]:
    d = dev(serial)
    return {"packages": d.app_list(filter="-3" if third_party else None)}


@app.post("/tap_text")
def tap_text(body: TapTextBody) -> dict[str, Any]:
    d = dev(body.serial)
    el = d(text=body.text)
    if not el.wait(timeout=body.timeout):
        raise HTTPException(404, f"element with text '{body.text}' not found")
    el.click()
    workflow.record(d, d.serial, "tap", selector={"text": body.text})
    return {"tapped": body.text}


@app.post("/tap")
def tap(body: TapBody) -> dict[str, Any]:
    d = dev(body.serial)
    d.click(body.x, body.y)
    workflow.record(d, d.serial, "tap", x=body.x, y=body.y)
    return {"tapped": [body.x, body.y]}


@app.post("/type")
def type_text(body: TypeBody) -> dict[str, Any]:
    d = dev(body.serial)
    if body.resource_id:
        el = d(resourceId=body.resource_id)
        if not el.wait(timeout=10):
            raise HTTPException(404, f"field {body.resource_id} not found")
        el.click()
    d.send_keys(body.text, clear=body.clear)
    workflow.record(d, d.serial, "type", text=body.text, clear=body.clear,
                    selector={"resource_id": body.resource_id} if body.resource_id else None)
    return {"typed": body.text}


@app.post("/press")
def press(body: PressBody) -> dict[str, Any]:
    d = dev(body.serial)
    d.press(body.key)
    workflow.record(d, d.serial, "press", key=body.key)
    return {"pressed": body.key}


@app.post("/swipe")
def swipe(body: SwipeBody) -> dict[str, Any]:
    d = dev(body.serial)
    d.swipe_ext(body.direction)
    workflow.record(d, d.serial, "swipe", direction=body.direction)
    return {"swiped": body.direction}


_behavior_locks: dict[str, threading.Lock] = {}
_behavior_guard = threading.Lock()


class ThreadsPostBody(BaseModel):
    text: str
    publish: bool = True          # False = заповнити композер, але НЕ публікувати
    serial: Optional[str] = None
    media: list[str] = []         # шляхи фото на пристрої (уже в галереї), у порядку поста


def _run_behavior(name: str, d: u2.Device, fn, *args: Any, **kwargs: Any) -> dict[str, Any]:
    """Виконати поведінку ексклюзивно на пристрої: два сценарії на одному
    пристрої перезапускають Threads один одному."""
    with _behavior_guard:
        lk = _behavior_locks.setdefault(d.serial, threading.Lock())
    if not lk.acquire(blocking=False):
        log.warning("%s rejected serial=%s: another behavior is running", name, d.serial)
        raise HTTPException(409, f"device {d.serial} is busy with another behavior")
    try:
        return fn(d, *args, **kwargs)
    except Exception as exc:  # noqa: BLE001
        log.exception("%s failed serial=%s", name, d.serial)
        raise HTTPException(400, f"{name}: {exc}")
    finally:
        lk.release()


@app.post("/behavior/threads-post")
def behavior_threads_post(body: ThreadsPostBody) -> dict[str, Any]:
    """Поведінка: створити пост у Threads (див. flows.threads_post)."""
    d = dev(body.serial)
    log.info("threads_post start serial=%s publish=%s len=%d", d.serial, body.publish, len(body.text))
    return _run_behavior("threads_post", d, flows.threads_post, body.text, publish=body.publish,
                         media=body.media)


class SerialBody(BaseModel):
    serial: Optional[str] = None


@app.post("/behavior/threads-metrics")
def behavior_threads_metrics(body: Optional[SerialBody] = None) -> dict[str, Any]:
    """Поведінка: зчитати перегляди/лайки/відповіді останніх дописів зі
    «Статистики» Threads (див. flows.threads_metrics). Нічого не публікує."""
    d = dev(body.serial if body else None)
    log.info("threads_metrics start serial=%s", d.serial)
    return _run_behavior("threads_metrics", d, flows.threads_metrics)


class DmScanBody(BaseModel):
    serial: Optional[str] = None
    folders: list[str] = ["inbox", "requests"]
    known: list[str] = []          # підписи рядків, уже оброблених бекендом
    max_open: int = 8


@app.post("/behavior/threads-dm-scan")
def behavior_threads_dm_scan(body: DmScanBody) -> dict[str, Any]:
    """Поведінка: непрочитані особисті зі «Вхідних»/«Запитів» (flows.threads_dm_scan).
    Нічого не надсилає."""
    d = dev(body.serial)
    log.info("threads_dm_scan start serial=%s folders=%s", d.serial, body.folders)
    return _run_behavior("threads_dm_scan", d, flows.threads_dm_scan,
                         folders=body.folders, known=body.known, max_open=body.max_open)


class CommentsScanBody(BaseModel):
    serial: Optional[str] = None
    max_rows: int = 30


@app.post("/behavior/threads-comments-scan")
def behavior_threads_comments_scan(body: CommentsScanBody) -> dict[str, Any]:
    """Поведінка: коментарі під нашими постами з «Дії → Розмови» (flows.threads_comments_scan)."""
    d = dev(body.serial)
    log.info("threads_comments_scan start serial=%s", d.serial)
    return _run_behavior("threads_comments_scan", d, flows.threads_comments_scan, max_rows=body.max_rows)


class CommentReplyItem(BaseModel):
    author: str
    text: str
    context: str = ""
    reply: str


class CommentsReplyBody(BaseModel):
    serial: Optional[str] = None
    items: list[CommentReplyItem]


@app.post("/behavior/threads-comments-reply")
def behavior_threads_comments_reply(body: CommentsReplyBody) -> dict[str, Any]:
    """Поведінка: опублікувати відповіді на коментарі (flows.threads_comments_reply)."""
    d = dev(body.serial)
    log.info("threads_comments_reply start serial=%s comments=%d", d.serial, len(body.items))
    return _run_behavior("threads_comments_reply", d, flows.threads_comments_reply,
                         [i.model_dump() if hasattr(i, "model_dump") else i.dict() for i in body.items])


class DmSendItem(BaseModel):
    username: str
    folder: str = "inbox"
    texts: list[str]


class DmSendBody(BaseModel):
    serial: Optional[str] = None
    items: list[DmSendItem]


@app.post("/behavior/threads-dm-send")
def behavior_threads_dm_send(body: DmSendBody) -> dict[str, Any]:
    """Поведінка: надіслати відповіді в особисті (flows.threads_dm_send)."""
    d = dev(body.serial)
    log.info("threads_dm_send start serial=%s chats=%d", d.serial, len(body.items))
    return _run_behavior("threads_dm_send", d, flows.threads_dm_send,
                         [i.model_dump() if hasattr(i, "model_dump") else i.dict() for i in body.items])

# --------------------------------- запис, сценарії та правила (workflow) ----
class RecordStartBody(BaseModel):
    name: str
    serial: Optional[str] = None


class RecordStopBody(BaseModel):
    serial: Optional[str] = None
    save: bool = True


class WorkflowBody(BaseModel):
    steps: list[dict[str, Any]] = []
    rules: list[dict[str, Any]] = []


class PlayBody(BaseModel):
    name: Optional[str] = None            # збережений сценарій...
    steps: Optional[list[dict[str, Any]]] = None   # ...або кроки прямо в запиті
    rules: list[dict[str, Any]] = []
    vars: dict[str, Any] = {}             # значення для {{змінних}} (логін, пароль, статус…)
    watch_seconds: float = 0              # >0: після кроків стежити за правилами
    serial: Optional[str] = None


def _wf_call(fn, *args: Any, **kwargs: Any) -> Any:
    try:
        return fn(*args, **kwargs)
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc))
    except (ValueError, workflow.MissingVar) as exc:
        raise HTTPException(400, str(exc))


@app.post("/workflow/record/start")
def workflow_record_start(body: RecordStartBody) -> dict[str, Any]:
    """Почати запис: далі кожен /tap, /type, /press, /swipe, /app/start пишеться кроком."""
    d = dev(body.serial)
    return _wf_call(workflow.record_start, body.name, d.serial)


@app.get("/workflow/record/status")
def workflow_record_status(serial: Optional[str] = None) -> dict[str, Any]:
    return workflow.record_status(serial or default_serial())


@app.post("/workflow/record/stop")
def workflow_record_stop(body: Optional[RecordStopBody] = None) -> dict[str, Any]:
    serial = (body.serial if body else None) or default_serial()
    return _wf_call(workflow.record_stop, serial, body.save if body else True)


@app.get("/workflows")
def workflows_list() -> dict[str, Any]:
    return {"workflows": workflow.list_workflows()}


@app.get("/workflows/{name}")
def workflows_get(name: str) -> dict[str, Any]:
    return _wf_call(workflow.load_workflow, name)


@app.put("/workflows/{name}")
def workflows_put(name: str, body: WorkflowBody) -> dict[str, Any]:
    """Зберегти/відредагувати сценарій вручну (додати правила, замінити текст на {{vars}})."""
    return _wf_call(workflow.save_workflow, name, {"steps": body.steps, "rules": body.rules})


@app.delete("/workflows/{name}")
def workflows_delete(name: str) -> dict[str, Any]:
    _wf_call(workflow.delete_workflow, name)
    return {"deleted": name}


@app.post("/workflow/play")
def workflow_play(body: PlayBody) -> dict[str, Any]:
    """Відтворити сценарій (з паузами 0.5-3 с і випадковими точками тапів) та, за
    потреби, стежити за правилами. Виконується ексклюзивно на пристрої."""
    if body.name:
        wf = _wf_call(workflow.load_workflow, body.name)
        if body.rules:
            wf["rules"] = body.rules
    elif body.steps is not None or body.rules:
        wf = {"steps": body.steps or [], "rules": body.rules}
    else:
        raise HTTPException(400, "потрібен name або steps/rules")
    d = dev(body.serial)
    log.info("workflow_play serial=%s name=%s steps=%d rules=%d", d.serial, body.name,
             len(wf.get("steps", [])), len(wf.get("rules", [])))
    return _run_behavior("workflow_play", d, workflow.play, wf, body.vars, body.watch_seconds)

# ------------------------------- AI-агент (Claude Haiku або Colibrì) ----
class AgentRunBody(BaseModel):
    goal: str
    steps: int = 60               # максимум кроків агента (1-60)
    model: Optional[str] = None   # claude-... або модель Colibrì; інакше AGENT_MODEL з automation/.env
    mode: str = "ui"              # ui - лише розмітка екрана; vision - скриншоти (mobile_agent.py)
    data: Optional[dict[str, Any]] = None   # дані для полів за плейсхолдерами (лише mode=ui)
    finish_after_fill: bool = False         # завершити, щойно всі дані вписані й перевірені
    apps: Optional[list[str]] = None        # пакети, у які дозволено вводити текст (mode=ui)
    serial: Optional[str] = None


@app.post("/agent/run")
def agent_run(body: AgentRunBody) -> dict[str, Any]:
    """Запустити агента у фоні. Пристрій зайнятий, доки агент працює (як і для поведінок)."""
    missing = agent_runner.available(body.mode)
    if missing:
        raise HTTPException(503, missing)
    if not body.goal.strip():
        raise HTTPException(400, "goal обов'язковий")
    d = dev(body.serial)
    with _behavior_guard:
        lk = _behavior_locks.setdefault(d.serial, threading.Lock())
    if not lk.acquire(blocking=False):
        raise HTTPException(409, f"device {d.serial} is busy with another behavior")
    try:
        job = agent_runner.start(d.serial, body.goal, body.steps, body.model, on_done=lk.release,
                                 mode=body.mode, data=body.data, apps=body.apps,
                                 finish_after_fill=body.finish_after_fill)
    except RuntimeError as exc:
        lk.release()
        raise HTTPException(409, str(exc))
    except ValueError as exc:
        lk.release()
        raise HTTPException(400, str(exc))
    except Exception as exc:  # noqa: BLE001
        lk.release()
        log.exception("agent_run failed to start")
        raise HTTPException(400, f"agent_run: {exc}")
    log.info("agent_run start serial=%s steps=%d goal=%r", d.serial, job.steps, body.goal[:80])
    return job.view()


@app.get("/agent/status")
def agent_status(serial: Optional[str] = None) -> dict[str, Any]:
    st = agent_runner.status(serial or default_serial())
    return st or {"running": False, "idle": True, "ready": agent_runner.available() is None,
                  "hint": agent_runner.available()}


@app.get("/agent/models")
def agent_models() -> dict[str, Any]:
    """Моделі для виконання промпту: Claude (якщо є ключ у automation/.env) і ті, що обслуговує Colibrì."""
    import local_llm
    return local_llm.available_models()


@app.post("/agent/stop")
def agent_stop(body: Optional[SerialBody] = None) -> dict[str, Any]:
    serial = (body.serial if body else None) or default_serial()
    return {"stopped": agent_runner.stop(serial)}


# ----------------------------------------- профіль маскування пристрою ----
class DeviceProfileBody(BaseModel):
    profile: Optional[dict[str, Any]] = None
    serial: Optional[str] = None
    key: Optional[str] = None       # ключ сховища (напр. profileId) — per-профіль


@app.get("/device/defaults")
def device_defaults() -> dict[str, Any]:
    """Дефолтні параметри маскування (під Pixel 7)."""
    return device_profile.default_profile()


@app.get("/device/profile")
def device_profile_get(serial: Optional[str] = None, key: Optional[str] = None) -> dict[str, Any]:
    """Збережений профіль за ключем key (per-профіль) або за serial (інакше дефолтний)."""
    store_key = key or serial or default_serial()
    return {"key": store_key, "serial": serial or default_serial(),
            "profile": device_profile.get_profile(store_key)}


@app.put("/device/profile")
def device_profile_put(body: DeviceProfileBody) -> dict[str, Any]:
    """Зберегти (відредагований) профіль за ключем key (per-профіль) або за serial."""
    store_key = body.key or body.serial or default_serial()
    if not body.profile:
        raise HTTPException(400, "profile обов'язковий")
    return {"key": store_key, "profile": device_profile.save_profile(store_key, body.profile)}


@app.get("/device/current")
def device_current(serial: Optional[str] = None) -> dict[str, Any]:
    """Фактичні параметри, прочитані з пристрою (що бачать застосунки)."""
    return device_profile.read_current(serial or default_serial())


def _only_emulator(serial: str) -> None:
    """Маскування міняє wm size/density і системні пропси — на справжньому
    телефоні це зіпсує його екран, а маскувати там нічого: пристрій і так справжній."""
    if not _is_emulator(serial):
        raise HTTPException(400, f"{serial} — фізичний телефон: маскування пристрою доступне лише для емуляторів")


@app.post("/device/apply")
def device_apply(body: Optional[DeviceProfileBody] = None) -> dict[str, Any]:
    """Застосувати профіль до запущеного пристрою (повертає по-полевий статус).

    serial — adb-ціль; key — ключ сховища (per-профіль), якщо profile не передано.
    """
    serial = (body.serial if body else None) or default_serial()
    _only_emulator(serial)
    prof = body.profile if (body and body.profile) else None
    key = body.key if body else None
    try:
        return device_profile.apply_profile(serial, prof, key=key)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"device apply: {exc}")


@app.post("/device/apply-persistent")
def device_apply_persistent(body: Optional[DeviceProfileBody] = None) -> dict[str, Any]:
    """Повна підміна ro.*-пропсів через /system/build.prop + ребут (надовго).

    Модифікує системний розділ і перезавантажує емулятор. serial — adb-ціль;
    key — ключ сховища (per-профіль), якщо profile не передано.
    """
    serial = (body.serial if body else None) or default_serial()
    _only_emulator(serial)
    prof = body.profile if (body and body.profile) else None
    key = body.key if body else None
    try:
        return device_profile.apply_persistent(serial, prof, key=key)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"device apply-persistent: {exc}")


class MediaBody(BaseModel):
    source: str                    # локальний шлях на хості моста (фото/відео)
    serial: Optional[str] = None
    dest_dir: Optional[str] = None


_MEDIA_EXTENSIONS = {
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".heic", ".heif", ".bmp",
    ".mp4", ".mov", ".m4v", ".3gp", ".mkv", ".webm", ".avi",
}


@app.post("/media/upload")
async def media_upload(
    request: Request,
    filename: str,
    serial: Optional[str] = None,
) -> dict[str, Any]:
    """Прийняти файл із браузера потоком і додати його в галерею пристрою."""
    raw_name = filename.replace("\\", "/").rsplit("/", 1)[-1].strip()
    ext = _Path(raw_name).suffix.lower()
    if ext not in _MEDIA_EXTENSIONS:
        raise HTTPException(400, f"непідтримуваний тип файлу: {ext or raw_name}")
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", _Path(raw_name).stem).strip("._-")[:80]
    safe_name = f"{stem or 'media'}{ext}"

    temp_dir = _Path(tempfile.mkdtemp(prefix="android-media-"))
    media_path = temp_dir / safe_name
    size = 0
    try:
        with media_path.open("wb") as output:
            async for chunk in request.stream():
                if chunk:
                    output.write(chunk)
                    size += len(chunk)
        if not size:
            raise HTTPException(400, "порожній файл")

        result = await run_in_threadpool(
            device_profile.push_media,
            serial or default_serial(),
            str(media_path),
        )
        if not result.get("ok"):
            raise HTTPException(400, result.get("error") or "media upload failed")
        return {**result, "name": safe_name, "size": size}
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"media upload: {exc}") from exc
    finally:
        try:
            shutil.rmtree(temp_dir)
        except OSError:
            log.exception("could not remove temporary media upload directory %s", temp_dir)


@app.post("/media/push")
def media_push(body: MediaBody) -> dict[str, Any]:
    """Залити фото/відео з ПК у галерею пристрою (з медіа-скануванням)."""
    serial = body.serial or default_serial()
    dest_dir = body.dest_dir or "/sdcard/DCIM/Camera"
    try:
        r = device_profile.push_media(serial, body.source, dest_dir)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"media push: {exc}")
    if not r.get("ok"):
        raise HTTPException(400, r.get("error") or "media push failed")
    return r


@app.get("/screenshot")
def screenshot(serial: Optional[str] = None) -> Response:
    try:
        img = dev(serial).screenshot()    # PIL.Image
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - агент uiautomator2 недоступний
        raise HTTPException(503, f"screenshot: {exc}")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return Response(content=buf.getvalue(), media_type="image/png")


@app.get("/hierarchy")
def hierarchy(serial: Optional[str] = None) -> Response:
    xml = dev(serial).dump_hierarchy()
    return Response(content=xml, media_type="application/xml")


if __name__ == "__main__":
    import uvicorn
    print(f"Android bridge on http://{HOST}:{PORT}  (device: {DEFAULT_SERIAL})")
    uvicorn.run(app, host=HOST, port=PORT, log_level="warning")
