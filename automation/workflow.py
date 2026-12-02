"""
Запис і відтворення дій + правила «з'явився елемент → зроби дію».

Формат файла automation/workflows/<name>.json:
{
  "name": "login-threads",
  "steps": [ <крок>, ... ],                      # виконуються по черзі
  "rules": [ {"when": <селектор>, "once": true, "then": [ <крок>, ... ]} ]
}

Крок (поле "action"):
  tap        {selector?, bounds?, x?, y?}        тап у випадкову точку ВСЕРЕДИНІ елемента
  type       {text, selector?, clear?}           ввести текст (у поле за селектором або у сфокусоване)
  press      {key}                               home/back/enter/…
  swipe      {direction}                         up/down/left/right
  app_start  {package}   app_stop {package}
  wait_for   {selector, timeout?}                чекати появи елемента
  sleep      {seconds}                           додаткова пауза
  http       {method?, url, body?}               запит куди завгодно (див. нижче)
  set_status {account_id, status, error?}        оновити authStatus акаунта в системі (бекенд)
  add_account{username, password, platform?, …}  додати акаунт у систему (бекенд)

Селектор: {text | text_contains | resource_id | desc | class} (усі задані поля мають збігтися).
Значення у рядках можуть містити {{змінна}} — підставляється з "vars" при запуску
(наприклад "text": "{{login}}"), тож один запис годиться для багатьох акаунтів.

Між КОЖНИМИ двома діями — випадкова пауза 0.5–3 с (humanize.pause); для тапів по
координатах — випадкова точка в межах елемента (humanize.point_in).
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Optional

import humanize

log = logging.getLogger("workflow")

DIR = Path(__file__).parent / "workflows"
BACKEND_URL = os.environ.get("BACKEND_URL", "http://127.0.0.1:5000").rstrip("/")
NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,60}$")
FALLBACK_BOX = 24          # тап по «голих» координатах: ±12 px навколо точки

ACTIONS = {"tap", "type", "press", "swipe", "app_start", "app_stop", "wait_for", "sleep",
           "http", "set_status", "add_account"}


# ------------------------------------------------------------ селектори ----
def _seg(s: str) -> str:
    return s.split("/")[-1]


def _clean(sel: dict[str, Any] | None) -> dict[str, Any]:
    return {k: v for k, v in (sel or {}).items()
            if k in ("text", "text_contains", "resource_id", "desc", "class") and v not in (None, "")}


def node_matches(a: dict[str, str], sel: dict[str, Any]) -> bool:
    for k, v in sel.items():
        if k == "resource_id":
            if _seg(a.get("resource-id", "")) != _seg(v):
                return False
        elif k == "text":
            vals = v if isinstance(v, (list, tuple, set)) else [v]
            if a.get("text", "") not in vals:
                return False
        elif k == "text_contains":
            if str(v).lower() not in a.get("text", "").lower():
                return False
        elif k == "desc":
            if a.get("content-desc", "") != v:
                return False
        elif k == "class":
            if a.get("class", "") != v:
                return False
    return True


def find_node(root: ET.Element, sel: dict[str, Any]) -> Optional[dict[str, str]]:
    sel = _clean(sel)
    if not sel:
        return None
    for n in root.iter("node"):
        if node_matches(n.attrib, sel):
            return dict(n.attrib)
    return None


def _root(d) -> ET.Element:
    return ET.fromstring(d.dump_hierarchy())


def _selector_for(a: dict[str, str]) -> dict[str, str]:
    """Найстабільніший селектор для вузла: resource-id > text > desc."""
    if a.get("resource-id"):
        return {"resource_id": _seg(a["resource-id"])}
    if a.get("text"):
        return {"text": a["text"]}
    if a.get("content-desc"):
        return {"desc": a["content-desc"]}
    return {}


def node_at(root: ET.Element, x: int, y: int) -> Optional[dict[str, str]]:
    """Найменший за площею вузол, що містить точку (x, y)."""
    best, best_area = None, None
    for n in root.iter("node"):
        try:
            x1, y1, x2, y2 = humanize.parse_bounds(n.attrib.get("bounds", ""))
        except ValueError:
            continue
        if x1 <= x <= x2 and y1 <= y <= y2:
            area = (x2 - x1) * (y2 - y1)
            if area > 0 and (best is None or area <= best_area):
                best, best_area = dict(n.attrib), area
    return best


# ---------------------------------------------------------- підстановки ----
class MissingVar(KeyError):
    pass


def render(obj: Any, vars_: dict[str, Any]) -> Any:
    """Підставити {{змінна}} у всі рядки (рекурсивно)."""
    if isinstance(obj, str):
        def sub(m: re.Match) -> str:
            k = m.group(1).strip()
            if k not in vars_:
                raise MissingVar(f"немає змінної {{{{{k}}}}} (передайте її у vars)")
            return str(vars_[k])
        return re.sub(r"\{\{\s*([\w.-]+)\s*\}\}", sub, obj)
    if isinstance(obj, list):
        return [render(i, vars_) for i in obj]
    if isinstance(obj, dict):
        return {k: render(v, vars_) for k, v in obj.items()}
    return obj


# --------------------------------------------------------------- запис ----
class Recorder:
    def __init__(self, name: str, serial: str) -> None:
        self.name, self.serial = name, serial
        self.steps: list[dict[str, Any]] = []
        self.started = time.time()

    def add(self, step: dict[str, Any]) -> None:
        self.steps.append(step)


_rec_lock = threading.Lock()
_recorders: dict[str, Recorder] = {}      # serial -> Recorder


def _check_name(name: str) -> str:
    if not NAME_RE.match(name or ""):
        raise ValueError("ім'я: лише латиниця, цифри, '-' і '_' (до 60 символів)")
    return name


def record_start(name: str, serial: str) -> dict[str, Any]:
    _check_name(name)
    with _rec_lock:
        _recorders[serial] = Recorder(name, serial)
    return {"recording": True, "name": name, "serial": serial}


def record_status(serial: str) -> dict[str, Any]:
    with _rec_lock:
        r = _recorders.get(serial)
    return {"recording": bool(r), "name": r.name if r else None, "steps": len(r.steps) if r else 0,
            "items": list(r.steps) if r else []}


def record_stop(serial: str, save: bool = True) -> dict[str, Any]:
    with _rec_lock:
        r = _recorders.pop(serial, None)
    if not r:
        raise ValueError("запис не запущено")
    wf = {"name": r.name, "steps": r.steps, "rules": []}
    if save:
        save_workflow(r.name, wf, keep_rules=True)
    return wf


def is_recording(serial: str) -> bool:
    with _rec_lock:
        return serial in _recorders


def record(d, serial: str, action: str, **params: Any) -> None:
    """Дописати крок, якщо для цього пристрою йде запис. Помилки запису не
    повинні ламати саму дію, тож усе обгорнуто."""
    with _rec_lock:
        r = _recorders.get(serial)
    if not r:
        return
    try:
        step: dict[str, Any] = {"action": action, **{k: v for k, v in params.items() if v is not None}}
        if action == "tap" and "x" in params:
            n = node_at(_root(d), params["x"], params["y"])
            if n:
                step["bounds"] = list(humanize.parse_bounds(n["bounds"]))
                step["selector"] = _selector_for(n)
        elif action == "type" and not params.get("selector"):
            focused = next((dict(n.attrib) for n in _root(d).iter("node")
                            if n.attrib.get("focused") == "true"), None)
            if focused:
                step["selector"] = _selector_for(focused)
        r.add(step)
    except Exception:  # noqa: BLE001
        log.exception("record %s failed", action)


# ------------------------------------------------------------ сховище ----
def _path(name: str) -> Path:
    return DIR / f"{_check_name(name)}.json"


def list_workflows() -> list[dict[str, Any]]:
    DIR.mkdir(exist_ok=True)
    out = []
    for p in sorted(DIR.glob("*.json")):
        try:
            wf = json.loads(p.read_text(encoding="utf-8"))
            out.append({"name": p.stem, "steps": len(wf.get("steps", [])), "rules": len(wf.get("rules", []))})
        except Exception:  # noqa: BLE001
            out.append({"name": p.stem, "error": "некоректний JSON"})
    return out


def load_workflow(name: str) -> dict[str, Any]:
    p = _path(name)
    if not p.exists():
        raise FileNotFoundError(f"сценарій {name} не знайдено")
    return json.loads(p.read_text(encoding="utf-8"))


def validate(wf: dict[str, Any]) -> None:
    def check(steps: Any, where: str) -> None:
        if not isinstance(steps, list):
            raise ValueError(f"{where}: має бути список")
        for i, s in enumerate(steps):
            if not isinstance(s, dict) or s.get("action") not in ACTIONS:
                raise ValueError(f"{where}[{i}]: невідома дія {s.get('action') if isinstance(s, dict) else s!r}")
    check(wf.get("steps", []), "steps")
    rules = wf.get("rules", [])
    if not isinstance(rules, list):
        raise ValueError("rules: має бути список")
    for i, r in enumerate(rules):
        if not _clean(r.get("when")):
            raise ValueError(f"rules[{i}].when: потрібен селектор (text/resource_id/desc/…)")
        check(r.get("then", []), f"rules[{i}].then")


def save_workflow(name: str, wf: dict[str, Any], keep_rules: bool = False) -> dict[str, Any]:
    """Зберегти сценарій. keep_rules: не затирати вже додані правила (при перезаписі зі запису)."""
    wf = {"name": name, "steps": wf.get("steps", []), "rules": wf.get("rules", [])}
    if keep_rules and _path(name).exists() and not wf["rules"]:
        wf["rules"] = load_workflow(name).get("rules", [])
    validate(wf)
    DIR.mkdir(exist_ok=True)
    _path(name).write_text(json.dumps(wf, ensure_ascii=False, indent=2), encoding="utf-8")
    return wf


def delete_workflow(name: str) -> None:
    p = _path(name)
    if not p.exists():
        raise FileNotFoundError(f"сценарій {name} не знайдено")
    p.unlink()


# ------------------------------------------------------- відтворення ----
def _wait_node(d, sel: dict[str, Any], timeout: float) -> Optional[dict[str, str]]:
    end = time.time() + timeout
    while True:
        n = find_node(_root(d), sel)
        if n or time.time() >= end:
            return n
        time.sleep(0.4)


def _bounds_for_tap(d, step: dict[str, Any], timeout: float) -> tuple[int, int, int, int]:
    """Де тапати: за селектором (актуальні bounds) -> записані bounds -> «голі» x,y."""
    sel = _clean(step.get("selector"))
    if sel:
        n = _wait_node(d, sel, timeout)
        if n:
            return humanize.parse_bounds(n["bounds"])
        if not step.get("bounds") and "x" not in step:
            raise RuntimeError(f"елемент {sel} не знайдено")
    if step.get("bounds"):
        return humanize.parse_bounds(step["bounds"])
    if "x" in step and "y" in step:
        h = FALLBACK_BOX // 2
        return step["x"] - h, step["y"] - h, step["x"] + h, step["y"] + h
    raise RuntimeError("tap: потрібен selector, bounds або x/y")


def _backend(method: str, path: str, body: Optional[dict] = None) -> dict[str, Any]:
    import requests

    r = requests.request(method, BACKEND_URL + path, json=body, timeout=20)
    if r.status_code >= 400:
        raise RuntimeError(f"бекенд {method} {path}: {r.status_code} {r.text[:200]}")
    try:
        return r.json()
    except ValueError:
        return {"status": r.status_code}


def run_step(d, step: dict[str, Any], timeout: float = 10) -> dict[str, Any]:
    a = step["action"]
    if a == "tap":
        d.click(*humanize.point_in(_bounds_for_tap(d, step, timeout)))
    if a == "type":
        sel = _clean(step.get("selector"))
        if sel:
            n = _wait_node(d, sel, timeout)
            if not n:
                raise RuntimeError(f"поле {sel} не знайдено")
            d.click(*humanize.point_in(n["bounds"]))
            humanize.pause(0.3, 0.8)          # дати клавіатурі піднятись
        d.send_keys(str(step.get("text", "")), clear=step.get("clear", True))
    elif a == "press":
        d.press(step["key"])
    elif a == "swipe":
        d.swipe_ext(step["direction"])
    elif a == "app_start":
        d.app_start(step["package"], wait=True)
    elif a == "app_stop":
        d.app_stop(step["package"])
    elif a == "wait_for":
        if not _wait_node(d, step["selector"], float(step.get("timeout", 10))):
            raise RuntimeError(f"елемент {_clean(step['selector'])} не з'явився")
    elif a == "sleep":
        time.sleep(float(step.get("seconds", 1)))
    elif a == "http":
        url = step["url"] if step["url"].startswith("http") else BACKEND_URL + step["url"]
        import requests

        r = requests.request(step.get("method", "POST"), url, json=step.get("body"), timeout=20)
        if r.status_code >= 400:
            raise RuntimeError(f"http {r.status_code}: {r.text[:200]}")
    elif a == "set_status":
        _backend("PATCH", f"/api/social-accounts/{step['account_id']}/auth-status",
                 {"authStatus": step["status"], "authError": step.get("error", "")})
    elif a == "add_account":
        body = {k: step[k] for k in ("platform", "displayName", "username", "password", "notes",
                                     "androidProfileId", "androidSerial") if k in step}
        _backend("POST", "/api/social-accounts", body)
    return {"action": a}


def run_steps(d, steps: list[dict[str, Any]], vars_: dict[str, Any], *, first_pause: bool = False,
              stop_on_error: bool = True, log_: Optional[list] = None) -> list[dict[str, Any]]:
    """Виконати кроки; між кожними двома — випадкова пауза 0.5–3 с."""
    results: list[dict[str, Any]] = log_ if log_ is not None else []
    for i, raw in enumerate(steps):
        if i > 0 or first_pause:
            humanize.pause()
        try:
            run_step(d, render(raw, vars_))
            results.append({"i": i, "action": raw["action"], "ok": True})
        except Exception as exc:  # noqa: BLE001
            log.warning("step %d %s failed: %s", i, raw.get("action"), exc)
            results.append({"i": i, "action": raw["action"], "ok": False, "error": str(exc)})
            if stop_on_error:
                break
    return results


def watch(d, rules: list[dict[str, Any]], vars_: dict[str, Any], seconds: float,
          interval: float = 1.0) -> list[dict[str, Any]]:
    """Стежити за екраном `seconds` с: коли з'являється елемент `when` — виконати `then`.

    once=true (за замовч.) — правило спрацьовує один раз за запуск; once=false —
    повторно, але не частіше ніж раз на `cooldown` с (за замовч. 10).
    """
    fired: dict[int, float] = {}
    events: list[dict[str, Any]] = []
    end = time.time() + seconds
    while time.time() < end:
        try:
            root = _root(d)
        except Exception as exc:  # noqa: BLE001
            log.warning("watch dump failed: %s", exc)
            time.sleep(interval)
            continue
        for idx, rule in enumerate(rules):
            once = rule.get("once", True)
            last = fired.get(idx)
            if last is not None and (once or time.time() - last < float(rule.get("cooldown", 10))):
                continue
            if rule.get("unless") and find_node(root, rule["unless"]):
                continue
            if find_node(root, rule["when"]):
                fired[idx] = time.time()
                humanize.pause()               # людина не реагує миттєво
                res = run_steps(d, rule.get("then", []), vars_)
                events.append({"rule": idx, "when": _clean(rule["when"]), "steps": res})
                break                          # екран змінився — новий дамп
        else:
            if all(r.get("once", True) and i in fired for i, r in enumerate(rules)):
                break                          # усі одноразові правила вже спрацювали
            time.sleep(interval)
    return events


def play(d, wf: dict[str, Any], vars_: Optional[dict[str, Any]] = None,
         watch_seconds: float = 0) -> dict[str, Any]:
    """Виконати сценарій: кроки, потім (якщо є правила й watch_seconds>0) стеження."""
    validate(wf)
    vars_ = vars_ or {}
    results = run_steps(d, wf.get("steps", []), vars_)
    events: list[dict[str, Any]] = []
    ok = all(r["ok"] for r in results)
    if ok and wf.get("rules") and watch_seconds > 0:
        events = watch(d, wf["rules"], vars_, watch_seconds)
    return {"ok": ok and all(s["ok"] for e in events for s in e["steps"]),
            "steps": results, "events": events}
