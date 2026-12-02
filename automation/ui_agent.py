"""
AI-агент, що керує телефоном ЛИШЕ через розмітку екрана (uiautomator dump), без скриншотів.

Цикл: розмітка -> компактний список елементів -> модель обирає дію (JSON) ->
виконуємо (тап у випадкову точку ВСЕРЕДИНІ елемента, паузи 0.5-3 с) -> нова розмітка.
Координати беруться з розмітки, тож модель не вгадує, куди клікати, і їй не потрібен
зір: підходить будь-яка текстова модель.

Запуск (venv моста, бо потрібен лише uiautomator2):
    .venv\\Scripts\\python.exe ui_agent.py "Відкрий Налаштування і зайди в Wi-Fi" --steps 10
    .venv\\Scripts\\python.exe ui_agent.py --dump      # показати, що бачить агент, без моделі

Модель за замовчуванням - AGENT_MODEL з automation/.env (claude-haiku-5-5 - Claude API; порожньо -
модель, яку обслуговує локальний Colibrì), див. local_llm.py: англійський промпт, відповідь - JSON.

Змінні: UI_AGENT_MODEL (перекриває AGENT_MODEL), ANTHROPIC_API_KEY, COLIBRI_URL, COLIBRI_MODEL, ANDROID_SERIAL.

Якщо в Colibrì завантажено GELab-Zero (є "gelab" у назві моделі), розмітка подається в її рідному
форматі: китайський промпт GELab, дії `action:CLICK<TAB>point:x,y`, координати 0-1000; точка
прив'язується до елемента розмітки, тож запобіжники нижче працюють так само.

Обмеження: не бачить того, чого немає в розмітці (вебвʼю, ігри, картинки без підпису, капчі).
Агент сам обирає дії — пробуйте на емуляторі/тестовому акаунті.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import sys
import time
import xml.etree.ElementTree as ET
from typing import Any, Callable, Optional

import humanize
import local_llm

def is_gelab(model: Optional[str]) -> bool:
    return "gelab" in (model or "").lower()


MODEL = local_llm.default_model("UI_AGENT_MODEL")     # з .env (AGENT_MODEL); "" - модель Colibrì
SERIAL = os.environ.get("ANDROID_SERIAL", "emulator-5554")
MAX_ITEMS = 70
MIN_SIDE = 6                                       # px: тонші елементи - обрізані краєм екрана
SKIP_PACKAGES = {"com.android.systemui"}          # статус-бар і навігація: для них є back/home
# екранна клавіатура: десятки клавіш «q», «w»… лише роздувають список; текст вводиться дією type
KEYBOARD_RE = re.compile(r"inputmethod|keyboard|honeyboard|swiftkey|gboard", re.I)
REPEAT_BLOCK, REPEAT_FAIL = 3, 5                  # та сама дія на тому самому екрані: блок / зупинка
# поля пошуку/адреси: після введення агент сам натискає Enter (у логін-формах - ні)
SEARCH_FIELD_RE = re.compile(r"search|address|url|query|omnibox|пошук|шука|поиск|найти|знайти|адрес", re.I)
ACTIONS = ["tap", "long_press", "type", "swipe", "back", "home", "open_app", "wait", "done", "fail"]

SYSTEM_PROMPT = """You control an Android phone to complete the user's task. You do NOT see the screen image.
Instead you get the list of UI elements from the current screen, each with an index in [brackets],
its type, label (text or description), resource id, flags and center position.

Reply with ONE JSON object and nothing else:
{"thought": "<one short sentence>", "action": "<action>", "index": <int or null>,
 "text": "<string or null>", "direction": "<up|down|left|right or null>", "package": "<string or null>"}

Actions:
- tap        index = element to tap
- long_press index = element to long-press
- type       text = what to type; index = the input field (or null if a field is already focused)
- swipe      direction: "up" scrolls to see content BELOW, "down" scrolls to see content ABOVE,
             "left"/"right" switch pages/tabs
- back       press Android Back
- home       go to the home screen
- open_app   package = Android package name (only if you know it exactly)
- wait       screen is loading, wait a bit
- done       the task is fully completed; put a short result in "text"
- fail       the task is impossible; put the reason in "text"

Input fields are shown with their real state: EMPTY or FILLED("value") (passwords show only the
number of characters). Rules for forms: check the "Input fields state" block on EVERY step; fill
every EMPTY field with "type" (one field per step); after typing, the history tells you whether the
field was VERIFIED - if it says NOT VERIFIED, type it again; press a submit button ("Log in", "Next",
"Sign up", ...) only when no needed field is EMPTY. Such taps are blocked by the system while fields are empty.

Photo gallery (picking a photo for a post): tap ANY photo tile once - the system itself selects the newest
photo (tapping tiles precisely can crash the app); then tap Done / Next. Do not tap the camera tile.

Rules: only use indexes from the CURRENT list. If an action did not change the screen, try something
different. If the needed element is not visible, scroll with swipe. Do not repeat finished steps."""

DECISION_SCHEMA = {
    "type": "object",
    "properties": {
        "thought": {"type": "string"},
        "action": {"type": "string", "enum": ACTIONS},
        "index": {"type": ["integer", "null"]},
        "text": {"type": ["string", "null"]},
        "direction": {"type": ["string", "null"]},
        "package": {"type": ["string", "null"]},
    },
    "required": ["thought", "action"],
}


# --------------------------------------------------------------- екран ----
def _label(a: dict[str, str]) -> str:
    return (a.get("text") or a.get("content-desc") or "").strip()


def _short_class(c: str) -> str:
    c = c.rsplit(".", 1)[-1]
    for k in ("EditText", "Button", "CheckBox", "Switch", "ImageView", "TextView", "RecyclerView",
              "ScrollView", "ListView", "ViewGroup", "Layout"):
        if k in c:
            return {"ViewGroup": "View", "Layout": "View"}.get(k, k)
    return c or "View"


def compact(xml: str, max_items: int = MAX_ITEMS) -> list[dict[str, Any]]:
    """Значущі елементи екрана: з підписом або інтерактивні. Текстові діти клікабельного
    батька не дублюються — їхній текст іде в підпис батька."""
    root = ET.fromstring(xml)
    items: list[dict[str, Any]] = []

    def walk(n: ET.Element, under_clickable: bool, in_scroll: bool = False) -> None:
        a = n.attrib
        if a.get("package") in SKIP_PACKAGES or KEYBOARD_RE.search(a.get("package", "")):
            return
        try:
            x1, y1, x2, y2 = humanize.parse_bounds(a.get("bounds", ""))
        except ValueError:
            x1 = y1 = x2 = y2 = 0
        # елементи, обрізані краєм екрана до смужки в кілька пікселів (вебсторінки, каруселі), - шум
        visible = x2 - x1 >= MIN_SIDE and y2 - y1 >= MIN_SIDE
        clickable = a.get("clickable") == "true"
        cls = a.get("class", "")
        flags = []
        if clickable:
            flags.append("tap")
        if a.get("long-clickable") == "true":
            flags.append("long")
        if "EditText" in cls:
            flags.append("edit")
        if a.get("scrollable") == "true":
            flags.append("scroll")
        for f in ("checked", "selected", "focused"):
            if a.get(f) == "true":
                flags.append(f)
        own = _label(a)
        field = None
        if "EditText" in cls:
            # text у полі — це введене значення (або підказка, якщо порожньо); назва поля — hint/опис/id
            text, hint = a.get("text", ""), a.get("hint", "")
            pwd = a.get("password") == "true"
            value = "" if (not text or text == hint) else text
            field = {"filled": bool(value), "value": None if pwd else value, "chars": len(value), "password": pwd}
            own = hint or a.get("content-desc", "") or a.get("resource-id", "").split("/")[-1]
        label = own
        if clickable and not own:
            kids = [_label(c.attrib) for c in n.iter("node") if c is not n and _label(c.attrib)]
            label = " · ".join(dict.fromkeys(kids))[:80]
        interactive = bool(set(flags) & {"tap", "long", "edit", "scroll"})
        if visible and (interactive or (own and not under_clickable)):
            items.append({
                "type": _short_class(cls), "label": label[:80],
                "id": a.get("resource-id", "").split("/")[-1], "flags": flags,
                "bounds": (x1, y1, x2, y2), "field": field, "in_scroll": in_scroll,
            })
        for c in n.findall("node"):
            walk(c, under_clickable or clickable, in_scroll or "scroll" in flags)

    for top in root.findall("node"):
        walk(top, False)
    seen: set = set()
    uniq = []
    for it in items:                                  # однакові підпис+місце (дублікати каруселей)
        k = (it["label"], it["bounds"], bool(it["field"]))
        if k not in seen:
            seen.add(k)
            uniq.append(it)
    items = uniq
    items = prioritize(items, max_items)
    for i, it in enumerate(items):
        it["i"] = i
    return items


def prioritize(items: list[dict[str, Any]], n: int) -> list[dict[str, Any]]:
    """Не більше n елементів, і не просто перші за деревом: панель застосунку (адресний рядок
    Chrome, вкладки) часто йде ПІСЛЯ вмісту сторінки. Спершу поля, потім кнопки з підписом поза
    прокручуваним вмістом (панелі, вкладки), потім кнопки вмісту, потім решта. Порядок зберігається."""
    if len(items) <= n:
        return items

    def rank(it: dict[str, Any]) -> int:
        active = bool(set(it["flags"]) & {"tap", "long", "edit"})
        if it.get("field"):
            return 0
        if active and it["label"]:
            return 2 if it.get("in_scroll") else 1
        return 3 if it["label"] else 4
    keep = set(id(it) for it in sorted(items, key=rank)[:n])
    return [it for it in items if id(it) in keep]


def render(items: list[dict[str, Any]]) -> str:
    if not items:
        return "(no elements visible in the UI tree)"
    lines = []
    for it in items:
        x1, y1, x2, y2 = it["bounds"]
        parts = [f"[{it['i']}] {it['type']}"]
        if it["label"]:
            parts.append(json.dumps(it["label"], ensure_ascii=False))
        if it["id"]:
            parts.append(f"id={it['id']}")
        if it["flags"]:
            parts.append("(" + ",".join(it["flags"]) + ")")
        if it.get("field"):
            parts.append(field_state(it))
        parts.append(f"@{(x1 + x2) // 2},{(y1 + y2) // 2}")
        lines.append(" ".join(parts))
    return "\n".join(lines)


def field_state(it: dict[str, Any]) -> str:
    """Стан поля вводу: EMPTY або FILLED (значення; для пароля - лише кількість символів)."""
    f = it["field"]
    if not f["filled"]:
        return "EMPTY"
    if f["password"]:
        return f"FILLED(hidden, {f['chars']} chars)"
    return f"FILLED({json.dumps(f['value'], ensure_ascii=False)})"


def fields_summary(items: list[dict[str, Any]]) -> str:
    rows = [f"[{it['i']}] {it['label'] or it['id'] or 'field'}: {field_state(it)}"
            for it in items if it.get("field")]
    if not rows:
        return ""
    empty = [r for r in rows if r.endswith("EMPTY")]
    tail = f"\nStill EMPTY: {len(empty)}. Fill them before pressing any submit button." if empty else \
        "\nAll visible input fields are filled."
    return "Input fields state:\n" + "\n".join(rows) + tail + "\n\n"


SUBMIT_RE = re.compile(r"\b(log ?in|sign ?in|sign ?up|submit|next|continue|create account|register|"
                       r"send|confirm|save|done|увійти|вхід|далі|продовжити|надіслати|зареєструват)", re.I)
GUARD = os.environ.get("UI_AGENT_GUARD", "1") != "0"
FREE_TEXT = os.environ.get("UI_AGENT_FREE_TEXT", "0") == "1"      # дозволити моделі вводити будь-який текст


# Завдання «напиши пост / придумай коментар»: текст має скласти сама модель, його немає в завданні.
COMPOSE_RE = re.compile(
    r"напиш|написа|склад(?:и|іть|ай)\b|придума|згенеруй|сформулюй|сочини|створи\w*\s+(?:\w+\s+)?(?:пост|допис|тред|коментар)"
    r"|\b(?:write|compose|draft|generate|come up with)\b|\bcreate (?:a |an )?(?:post|thread|comment)\b", re.I)


def clean_dashes(text: str) -> str:
    """У текстах постів лише звичайний дефіс: довгі тире (— –) виглядають як текст від ШІ."""
    return re.sub(r"\s*[—–]\s*", " - ", text)


def compose_allowed(goal: str) -> bool:
    """Чи просить завдання саме скласти текст (тоді модель не обмежена словами із завдання)."""
    return FREE_TEXT or bool(COMPOSE_RE.search(goal or ""))


def text_authorized(text: str, goal: str, data: dict[str, Any], target: Optional[dict[str, Any]] = None) -> bool:
    """Модель може вводити лише те, що є в завданні або наданих даних - не вигадувати значення.
    Виняток: завдання просить щось написати. Пароль і далі лише з даних, вигаданим не буває."""
    t = _squash(text)
    if not t:
        return True
    if t in _squash(goal) or any(t == _squash(str(v)) for v in data.values()):
        return True
    secret = bool(target and target.get("field") and target["field"]["password"])
    return compose_allowed(goal) and not secret


# Галерея Threads (вибір фото для поста): сітка плиток gallery_picker_grid_item_container.
# Перша плитка - камера, далі фото, найновіші першими. Тап моделі по плитці (особливо по камері чи
# по вже вибраному) вішав застосунок, тому модель плитки не тапає: система сама бере найновіше фото.
GALLERY_ITEM_ID = "gallery_picker_grid_item_container"
GALLERY_THUMB_RE = re.compile(r"Ескіз|Эскиз|thumbnail", re.I)
GALLERY_SELECTED_RE = re.compile(r"^(Вибрано|Выбрано|Selected)", re.I)


def gallery_redirect(dec: dict[str, Any], items: list[dict[str, Any]]) -> Optional[tuple[str, Any]]:
    """Тап (чи довгий тап) по плитці галереї -> ("pick", індекс найновішого невибраного фото)
    або ("block", повідомлення моделі). Для інших дій і елементів - None."""
    if dec["action"] not in ("tap", "long_press") or dec.get("index") is None:
        return None
    if items[dec["index"]].get("id") != GALLERY_ITEM_ID:
        return None
    thumbs = [it for it in items if it.get("id") == GALLERY_ITEM_ID and GALLERY_THUMB_RE.search(it["label"])]
    thumbs.sort(key=lambda it: (it["bounds"][1], it["bounds"][0]))      # зверху вниз, зліва направо = найновіші першими
    free = [it for it in thumbs if not GALLERY_SELECTED_RE.match(it["label"])]
    if free and not any(GALLERY_SELECTED_RE.match(it["label"]) for it in thumbs):
        return "pick", free[0]["i"]
    if len(thumbs) > len(free):
        return "block", ("BLOCKED: do not tap gallery tiles. A photo is already selected by the system: "
                         "tap the Done / Next button now.")
    return "block", "BLOCKED: no photo thumbnails are visible in the gallery yet. Use wait, do not tap the tiles."


def empty_fields(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [it for it in items if it.get("field") and not it["field"]["filled"]]


def guard_block(dec: dict[str, Any], items: list[dict[str, Any]]) -> Optional[str]:
    """Не даємо натиснути «Log in»/«Next»/… поки на екрані є порожні поля вводу."""
    if not GUARD or dec["action"] != "tap" or dec.get("index") is None:
        return None
    it = items[dec["index"]]
    if it.get("field") or not SUBMIT_RE.search(it["label"] or ""):
        return None
    empty = empty_fields(items)
    if not empty:
        return None
    names = ", ".join(f"[{e['i']}] {e['label'] or e['id']}" for e in empty)
    return f'BLOCKED tap on "{it["label"]}": fields are still EMPTY: {names}. Fill them first with "type".'


def _squash(v: str) -> str:
    """Для порівняння ігноруємо форматування: 555-0100 == 5550100, регістр, пробіли, дужки."""
    return re.sub(r"[\W_]+", "", v or "").lower()


def verify_typed(items: list[dict[str, Any]], target: dict[str, Any], typed: str) -> tuple[bool, str]:
    """Після введення: знаходимо те саме поле (за bounds або id) і звіряємо значення."""
    cur = next((i for i in items if i.get("field") and i["bounds"] == target["bounds"]), None) or \
        next((i for i in items if i.get("field") and target["id"] and i["id"] == target["id"]), None)
    name = target["label"] or target["id"] or "field"
    if cur is None:
        return False, f'field "{name}" not found on screen after typing (screen changed?)'
    f = cur["field"]
    if not f["filled"]:
        return False, f'field "{name}" is still EMPTY after typing'
    if f["password"]:
        ok = f["chars"] == len(typed) or f["chars"] > 0
        return ok, f'field "{name}" FILLED (hidden, {f["chars"]} chars)'
    if f["value"] == typed or typed in (f["value"] or "") or (_squash(typed) and _squash(f["value"]) == _squash(typed)):
        return True, f'field "{name}" contains {json.dumps(f["value"], ensure_ascii=False)}'
    return False, f'field "{name}" contains {json.dumps(f["value"], ensure_ascii=False)} instead of {json.dumps(typed, ensure_ascii=False)}'


# --- автозаповнення за плейсхолдерами (hint/назва/id) ---------------------------------
# Ключ даних -> шаблон, що шукається в тексті підказки поля. Порядок має значення:
# спершу точніші. Мови: англійська, українська, російська.
FIELD_PATTERNS: list[tuple[str, str]] = [
    ("first_name", r"first.?name|given.?name|forename|^name$|ім.?я(?!.*користувач)|имя(?!.*пользоват)"),
    ("last_name", r"last.?name|sur.?name|family.?name|прізвище|фамилия"),
    ("full_name", r"full.?name|\bname\b|повне ім|полное имя"),
    ("birth_date", r"birth|dob|народж|рожд"),
    ("email", r"e-?mail|електронн|почт|пошт"),
    ("phone", r"phone|mobile|\btel\b|телефон|номер"),
    ("username", r"user.?name|login|handle|нік|логін|логин|користувач|пользоват"),
    # код з листа/SMS на екрані підтвердження (ключ "code" - лише для фази введення коду)
    ("code", r"\bcode\b|\bкод\b|\bкод[уі]\b"),
]


def _norm_key(s: str) -> str:
    return re.sub(r"[\s_\-]+", "_", s.strip().lower())


def match_field(it: dict[str, Any], data: dict[str, Any]) -> Optional[tuple[str, str]]:
    """За плейсхолдером/назвою поля підібрати ключ і значення з `data`. None - не знайшли."""
    f = it.get("field")
    if not f:
        return None
    d = {_norm_key(k): str(v) for k, v in data.items() if v not in (None, "")}
    hay = " ".join([it.get("label", ""), it.get("id", "")]).lower().replace("_", " ")

    def have(key: str) -> Optional[tuple[str, str]]:
        if key in d:
            return key, d[key]
        if key == "full_name" and d.get("first_name"):
            return "full_name", f'{d["first_name"]} {d.get("last_name", "")}'.strip()
        if key == "username" and "login" in d:
            return "login", d["login"]
        return None

    if f["password"] or re.search(r"pass.?word|пароль", hay):
        return have("password")
    # комбіноване поле: «Phone number, username or email» (вхід) або «Mobile number or email» (реєстрація).
    # Логін - лише якщо поле саме його згадує; без цього слова (форма реєстрації) пріоритет у пошти.
    if re.search(r"phone|mobile|телефон", hay) and re.search(r"user.?name|e-?mail|логін|логин|пошт|почт", hay):
        if re.search(r"user.?name|логін|логин", hay):
            return have("username") or have("email") or have("phone")
        return have("email") or have("phone") or have("username")
    for key, pat in FIELD_PATTERNS:
        if re.search(pat, hay):
            hit = have(key)
            if hit:
                return hit
    # довільні ключі користувача: ключ (з пробілами) зустрічається в підказці
    for k, v in d.items():
        if k.replace("_", " ") in hay:
            return k, v
    return None


def pick_autofill(items: list[dict[str, Any]], data: dict[str, Any],
                  attempts: dict[str, int], max_attempts: int = 2) -> Optional[tuple[int, str, str]]:
    """Перше ПОРОЖНЄ поле, для якого є дані (заповнені не чіпаємо, не перезаписуємо)."""
    for it in items:
        if not it.get("field") or it["field"]["filled"]:
            continue
        hit = match_field(it, data)
        key = it["label"] or it["id"] or str(it["bounds"])
        if not hit or attempts.get(key, 0) >= max_attempts:
            continue
        want = _squash(hit[1])
        already = any(o is not it and o.get("field") and not o["field"]["password"]
                      and want and _squash(o["field"]["value"]) == want for o in items)
        if already and not it["field"]["password"]:
            continue                      # те саме значення вже стоїть в іншому полі (напр. форма додала ще один рядок)
        return it["i"], hit[0], hit[1]
    return None


def signature(items: list[dict[str, Any]]) -> str:
    s = "|".join(f"{it['label']}#{it['id']}#{it['bounds']}#{field_state(it) if it.get('field') else ''}"
                 for it in items)
    return hashlib.md5(s.encode("utf-8")).hexdigest()


# --------------------------------------------------------------- модель ----
# Знайомі пакети -> назва для моделі. Без підпису модель не впізнає пакет: Threads
# (com.instagram.barcelona) з екраном входу через Instagram вона вважала «не тим застосунком».
APP_LABELS = {
    "com.instagram.barcelona": "Threads; its login/account screens mention Instagram - it is still Threads",
    "com.instagram.android": "Instagram", "org.telegram.messenger": "Telegram",
    "com.android.chrome": "Chrome", "com.android.settings": "Settings", "com.google.android.gm": "Gmail",
    "com.google.android.apps.nexuslauncher": "home screen / launcher",
    "com.google.android.googlequicksearchbox": "Google Search", "com.google.android.youtube": "YouTube",
    "com.android.vending": "Play Store", "com.google.android.calendar": "Calendar",
    "com.google.android.apps.photos": "Photos", "com.google.android.contacts": "Contacts",
    "com.google.android.dialer": "Phone", "com.google.android.apps.messaging": "Messages",
    "com.google.android.deskclock": "Clock", "com.google.android.apps.maps": "Maps",
    "com.android.camera2": "Camera", "com.google.android.documentsui": "Files",
}


def app_label(pkg: str) -> str:
    name = APP_LABELS.get(pkg)
    return f"{pkg} ({name})" if name else pkg


def build_messages(goal: str, app: str, items: list[dict[str, Any]], history: list[str],
                   apps: Optional[list[str]] = None, autofill: bool = False,
                   allowed: Optional[list[str]] = None, data_done: bool = False) -> list[dict]:
    hist = "\n".join(history[-10:]) if history else "(nothing yet)"
    apps_s = f"Launchable apps (for open_app): {', '.join(map(app_label, apps))}\n\n" if apps else ""
    auto_s = ("Autofill is ON: the system fills EMPTY fields whose placeholder matches the known data "
              "(you never see the data). Do NOT type into such fields yourself; handle everything else "
              "(navigation, other fields from the task text).\n"
              + ("All known data is already entered: if the task needs nothing else, use done.\n"
                 if data_done else "")
              + ("Never invent values (names, emails, passwords): type only text that appears in the task"
                 + (", except the text you are asked to write.\n\n" if compose_allowed(goal) else ".\n\n"))
              ) if autofill else ""
    if compose_allowed(goal):
        auto_s += ("The task asks you to WRITE text (post, comment): compose it yourself in the language of the task, "
                   "short and natural, and type it into the composer with one \"type\" action. "
                   "A NEW post is written in the Create / New thread screen, NOT in a reply box under someone else's post. "
                   "Use only a plain hyphen \"-\", never long dashes. "
                   "Never type passwords or personal data you were not given.\n\n")
    where = ""
    if allowed:
        ok = "OK" if app in allowed else f"WRONG APP - go back to {app_label(allowed[0])} before typing"
        where = f"Text may be typed ONLY in: {', '.join(map(app_label, allowed))} (current app status: {ok})\n"
    user = (f"Task: {goal}\n\n{apps_s}{auto_s}Steps done so far:\n{hist}\n\n{fields_summary(items)}"
            f"Current app: {app_label(app)}\n{where}Screen elements:\n{render(items)}\n\nNext action (JSON):")
    return [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": user}]


def chat(messages: list[dict], model: str = MODEL) -> str:
    """Відповідь моделі (Claude або Colibrì - за назвою). Формат GELab (<THINK> + дія) довший за JSON."""
    return local_llm.chat(messages, model or None, max_tokens=512 if is_gelab(model) else 300)


def parse_decision(raw: str, n_items: int) -> dict[str, Any]:
    m = re.search(r"\{.*\}", raw or "", re.S)
    if not m:
        raise ValueError(f"модель не повернула JSON: {raw[:120]!r}")
    d = json.loads(m.group(0))
    act = d.get("action")
    if act not in ACTIONS:
        raise ValueError(f"невідома дія {act!r}")
    if act in ("tap", "long_press") or (act == "type" and d.get("index") is not None):
        idx = d.get("index")
        if not isinstance(idx, int) or not 0 <= idx < n_items:
            raise ValueError(f"index {idx!r} поза списком (0..{n_items - 1})")
    if act == "type" and not d.get("text"):
        raise ValueError("type без text")
    if act == "swipe" and d.get("direction") not in ("up", "down", "left", "right"):
        raise ValueError("swipe без direction")
    if act == "open_app" and not d.get("package"):
        raise ValueError("open_app без package")
    return d


# ------------------------------------------------ GELab-Zero поверх розмітки ----
# Назви застосунків, які GELab пише в AWAKE -> пакет (решта шукається серед пакетів лаунчера).
GELAB_APPS = {
    "threads": "com.instagram.barcelona", "instagram": "com.instagram.android",
    "telegram": "org.telegram.messenger", "settings": "com.android.settings",
    "设置": "com.android.settings", "налаштування": "com.android.settings",
    "chrome": "com.android.chrome", "gmail": "com.google.android.gm",
}
SNAP_RADIUS = 60          # 0-1000: наскільки далеко від елемента може бути точка моделі
# Розбір промпта на GTX 1660 Ti росте швидше за довжину (730 ток ~2 с, 3500 ток ~30 с),
# тому GELab бачить скорочений список: лише елементи з підписом або поля, короткі підписи.
GELAB_MAX_ITEMS = int(os.environ.get("GELAB_MAX_ITEMS", "45"))
GELAB_LABEL = 48
# У GELab немає дії «Назад»/«Додому»: показуємо їх як кнопки внизу екрана (системна навігація
# з розмітки вирізана), а тап по них виконується як справжня кнопка Android.
NAV_BUTTONS = (("back", "Back (system button: previous screen)", 0, 333),
               ("home", "Home (system button)", 333, 666))


def gelab_view(items: list[dict[str, Any]], size: tuple[int, int]) -> list[dict[str, Any]]:
    """Те, що бачить і куди «натискає» GELab: елементи з підписом/поля + системні кнопки."""
    view = prioritize([it for it in items if it["label"] or it.get("field")], GELAB_MAX_ITEMS)
    # порядок як на екрані (зверху вниз, зліва направо), а не як у дереві: інакше панель
    # застосунку опиняється в кінці списку, і модель плутає координати
    view.sort(key=lambda it: (it["bounds"][1] // 8, it["bounds"][0]))
    w, h = size
    for act, label, x1, x2 in NAV_BUTTONS:
        view.append({"type": "SystemButton", "label": label, "id": "", "flags": ["tap"], "field": None,
                     "bounds": (x1 * w // 1000, 985 * h // 1000, x2 * w // 1000, h), "i": None, "virtual": act})
    return view


def screen_size(dev, items: list[dict[str, Any]]) -> tuple[int, int]:
    try:
        w, h = dev.window_size()
        if w > 0 and h > 0:
            return int(w), int(h)
    except Exception:  # noqa: BLE001
        pass
    w = max((it["bounds"][2] for it in items), default=0)
    h = max((it["bounds"][3] for it in items), default=0)
    return (w, h) if w > 0 and h > 0 else (1080, 2400)


def _box(it: dict[str, Any], size: tuple[int, int]) -> tuple[int, int, int, int]:
    """bounds у пікселях -> 0-1000 (система координат GELab)."""
    w, h = size
    x1, y1, x2, y2 = it["bounds"]
    return x1 * 1000 // w, y1 * 1000 // h, x2 * 1000 // w, y2 * 1000 // h


def render_gelab(items: list[dict[str, Any]], size: tuple[int, int]) -> str:
    if not items:
        return "（界面元素列表为空）"
    rows = []
    for it in items:
        x1, y1, x2, y2 = _box(it, size)
        label = json.dumps(_cut(it["label"] or it["id"] or ""), ensure_ascii=False)
        state = ""
        if it.get("field"):
            st = field_state(it)                      # довгий URL у полі - зайві сотні токенів
            state = f" 状态:{st if len(st) <= GELAB_LABEL + 10 else st[:GELAB_LABEL + 7] + '…)'}"
        # лише центр: межі елемента подвоювали довжину рядка, а розбір промпта росте нелінійно
        rows.append(f"- {it['type']} {label} [{','.join(it['flags']) or '-'}]{state} "
                    f"中心:{(x1 + x2) // 2},{(y1 + y2) // 2}")
    return "\n".join(rows)


def _cut(text: str, n: int = GELAB_LABEL) -> str:
    return text if len(text) <= n else text[:n - 1] + "…"


def build_gelab_messages(goal: str, app: str, items: list[dict[str, Any]], history: list[str],
                         size: tuple[int, int], summary: str = "", autofill: bool = False,
                         allowed: Optional[list[str]] = None, data_done: bool = False) -> list[dict]:
    """Рідний промпт GELab, але замість скриншота - список елементів розмітки (0-1000).
    Відгуки системи (VERIFIED / BLOCKED / screen did NOT change) йдуть в історію, щоб
    модель бачила, що її дію заблоковано чи не підтверджено."""
    import gelab_agent

    hist = summary.strip()
    if history:
        hist = (hist + "\n" if hist else "") + "System feedback on recent steps:\n" + "\n".join(history[-4:])
    notes = []
    fields = [it for it in items if it.get("field")]
    if fields:
        empty = sum(1 for it in fields if not it["field"]["filled"])
        notes.append("Input fields: " + "; ".join(
            f'{json.dumps(it["label"] or it["id"] or "field", ensure_ascii=False)}={field_state(it)}' for it in fields)
            + (f". Still EMPTY: {empty} - fill them before tapping a submit button." if empty
               else ". All visible input fields are filled."))
    focused = next((it for it in fields if "focused" in it["flags"]), None)
    if focused is not None:
        notes.append(f'Input field {json.dumps(focused["label"] or focused["id"] or "field", ensure_ascii=False)} '
                     "is focused and the keyboard is open: to enter text use action:TYPE with value:<text>; "
                     "do NOT CLICK this field again.")
    if autofill:
        notes.append("Autofill is ON: the system itself types the known data into EMPTY fields whose name matches "
                     "(you never see the data). Do not TYPE into such fields; handle navigation and other fields."
                     + (" All known data is already entered: if nothing else is needed, use COMPLETE." if data_done else "")
                     + (" Never invent values (names, emails, passwords): TYPE only text that appears in the task"
                        + (", except the text you are asked to write." if compose_allowed(goal) else ".")))
    if compose_allowed(goal):
        notes.append("The task asks you to WRITE text (post, comment): compose it yourself in the language of the task, "
                     "short and natural, and enter it with one TYPE action. A NEW post goes in the Create / New thread screen, "
                     "not in a reply box under someone else's post. Plain hyphen only, no long dashes. "
                     "Never type passwords or personal data.")
    if allowed:
        ok = "OK" if app in allowed else f"WRONG APP - go back to {allowed[0]} before typing"
        notes.append(f"Text may be typed ONLY in: {', '.join(allowed)} (current app status: {ok}).")
    screen = (f"当前没有屏幕截图。当前应用：{app}\n"
              + "".join(n + "\n" for n in notes)
              + "以下是当前屏幕上的界面元素列表（坐标已归一化到 0-1000，点击或输入时请使用列表中元素的中心坐标）。"
              "方括号是元素属性：tap=可点击，long=可长按，edit=输入框，scroll=可滑动，-=仅文字（点击无效，"
              "请点击带 tap 的按钮）。返回上一页请点击 Back (system button)。列表外的位置无法点击。\n"
              + render_gelab(gelab_view(items, size), size) + "\n")
    prompt = gelab_agent.build_prompt(goal, hist).replace("当前手机屏幕截图如下：\n", screen)
    return [{"role": "user", "content": prompt}]


# лише нумеровані пункти: рядки з «-» бувають у самому тексті (пости), їх не ділимо
STEP_RE = re.compile(r"^\s*\d{1,2}[.)]\s+(.+?)\s*$")


def split_steps(goal: str) -> list[str]:
    """«Відкрий Chrome і зроби:\n1. ...\n2. ...\nНе пропускай кроків.» -> пункти списку.
    Вступ (застосунок) додається до першого пункту, завершальні умови - до останнього.
    Менше двох пунктів - завдання як є."""
    lines = [ln for ln in (goal or "").splitlines() if ln.strip()]
    marks = [STEP_RE.match(ln) for ln in lines]
    idx = [i for i, m in enumerate(marks) if m]
    if len(idx) < 2:
        return [goal]
    clean = lambda s: re.sub(r"\*\*|__", "", s).strip()  # noqa: E731 - markdown-виділення моделі не потрібні
    steps = [clean(marks[i].group(1)) for i in idx]
    intro = clean(" ".join(lines[:idx[0]])).rstrip(":：")
    intro = re.sub(r"\s*(and )?(perform|do|complete) the following( actions| steps)?\s*$", "", intro, flags=re.I)
    tail = clean(" ".join(lines[idx[-1] + 1:]))
    if intro:
        steps[0] = f"{intro}: {steps[0]}" if not re.match(r"(?i)open", steps[0]) else f"{intro}, then {steps[0]}"
    if tail:
        steps[-1] = f"{steps[-1]} ({tail})"
    return steps


def subtask_goal(subtasks: list[str], k: int) -> str:
    if len(subtasks) == 1:
        return subtasks[0]
    done = "; ".join(f"{i + 1}. {s[:50]}" for i, s in enumerate(subtasks[:k]))
    return f"{subtasks[k]}" + (f"\n(Already done before, do NOT repeat: {done})" if done else "")


# Дієслово в пункті -> дії, без яких його не можна вважати виконаним (GELab охоче каже COMPLETE).
EXPECTED_ACTIONS: list[tuple[re.Pattern, set[str], str]] = [
    (re.compile(r"scroll|swipe|прокрут|гортай|пролистай|листай", re.I), {"swipe"}, "SLIDE"),
    (re.compile(r"\b(type|enter|input|write|search for)\b|введи|напиши|впиши|ввести|набери", re.I), {"type"}, "TYPE"),
    (re.compile(r"\b(click|tap|press|open)\b|натисн|натисни|відкрий|открой|нажми|тапни", re.I),
     {"tap", "long_press", "open_app", "back", "home", "type"}, "CLICK"),
]
WAIT_RE = re.compile(r"\bwait\b|зачека|почека|подожд|дочека", re.I)


def missing_action(task: str, done_actions: set[str]) -> Optional[str]:
    """Яку дію (у термінах GELab) пункт вимагає, але її ще не було. None - усе гаразд."""
    for pat, kinds, name in EXPECTED_ACTIONS:
        if pat.search(task) and not (done_actions & kinds):
            return name
    return None


def snap(point: list[int], items: list[dict[str, Any]], size: tuple[int, int],
         fields_only: bool = False) -> Optional[int]:
    """Точка GELab (0-1000) -> індекс елемента (див. snap_item)."""
    it = snap_item(point, items, size, fields_only)
    return None if it is None else it["i"]


def snap_item(point: list[int], items: list[dict[str, Any]], size: tuple[int, int],
              fields_only: bool = False) -> Optional[dict[str, Any]]:
    """Точка GELab (0-1000) -> елемент: найменший клікабельний, що її містить; інакше найближчий
    центр у межах SNAP_RADIUS. None - точка не біля жодного елемента."""
    x, y = point
    pool = [it for it in items if it.get("field")] if fields_only else items
    inside = [it for it in pool if (lambda b: b[0] <= x <= b[2] and b[1] <= y <= b[3])(_box(it, size))]
    active = [it for it in inside if set(it["flags"]) & {"tap", "long", "edit"}]
    inside = active or inside                         # клікабельний елемент важливіший за підпис над ним
    if inside:
        return min(inside, key=lambda it: (lambda b: (b[2] - b[0]) * (b[3] - b[1]))(_box(it, size)))

    def dist(it: dict[str, Any]) -> float:
        b = _box(it, size)
        return (((b[0] + b[2]) / 2 - x) ** 2 + ((b[1] + b[3]) / 2 - y) ** 2) ** 0.5

    near = min(pool, key=dist, default=None)
    return near if near is not None and dist(near) <= SNAP_RADIUS else None


def named_item(explain: str, view: list[dict[str, Any]]) -> Optional[dict[str, Any]]:
    """Елемент, який модель назвала в поясненні в лапках ('Search', "Log in"), якщо такий
    у списку рівно один клікабельний. 4B-модель часто описує правильну ціль, але ставить
    точку на сусідній елемент - назва надійніша за координати."""
    quoted = [q.strip() for q in re.findall(r"['\"“‘«]([^'\"”’»]{2,60})['\"”’»]", explain)]
    for q in quoted:
        ql = q.lower()
        hits = [it for it in view if set(it["flags"]) & {"tap", "long", "edit"}
                and (it["label"] or it["id"]) and (it["label"] or it["id"]).lower() == ql]
        if not hits:                                  # «'Search or type web address' field»
            hits = [it for it in view if set(it["flags"]) & {"tap", "long", "edit"} and len(ql) >= 4
                    and ql in (it["label"] or it["id"] or "").lower()]
        if len(hits) == 1:
            return hits[0]
    return None


def resolve_app(name: str, apps: Optional[list[str]]) -> Optional[str]:
    n = (name or "").strip()
    if not n:
        return None
    if "." in n and " " not in n:                     # уже пакет
        return n
    low = n.lower()
    if low in GELAB_APPS:
        return GELAB_APPS[low]
    for name_, pkg in GELAB_APPS.items():             # «Google Chrome», «Threads app»
        if re.search(rf"(?<![a-z]){re.escape(name_)}(?![a-z])", low):
            return pkg
    token = re.sub(r"[^a-z0-9]", "", low)
    for p in apps or []:
        if token and token in re.sub(r"[^a-z0-9]", "", p.lower()):
            return p
    words = [w for w in re.findall(r"[a-z0-9]{4,}", low) if w not in ("google", "android", "open", "launch")]
    for p in apps or []:                              # хоча б одне значуще слово назви в пакеті
        if any(w in p.lower() for w in words):
            return p
    return None


def gelab_to_decision(raw: str, items: list[dict[str, Any]], size: tuple[int, int],
                      apps: Optional[list[str]] = None) -> dict[str, Any]:
    """Відповідь GELab -> рішення у форматі ui_agent (з тією ж перевіркою, що й JSON).
    `_summary` - нова історія від моделі для наступного кроку."""
    import gelab_agent

    a = gelab_agent.parse_action(raw)
    gelab_agent.validate(a)
    act = a["action"]
    d: dict[str, Any] = {"thought": a.get("explain") or a.get("cot", ""), "index": None, "text": None,
                         "direction": None, "package": None, "_summary": a.get("summary", "")}
    view = gelab_view(items, size)
    if act in ("CLICK", "LONGPRESS"):
        it = snap_item(a["point"], view, size)
        named = named_item(a.get("explain") or "", view)
        if named is not None and named is not it:     # «натискаю 'Search'», а точка - на сусідові
            it = named
        if it is None:
            raise ValueError(f"point {a['point']} is not on any element of the list; use an element center")
        if it.get("virtual"):                         # системна кнопка Back/Home
            d["action"] = it["virtual"]
        else:
            d.update(action="tap" if act == "CLICK" else "long_press", index=it["i"])
    elif act == "TYPE":
        it = snap_item(a["point"], view, size, fields_only=True) if "point" in a else None
        d.update(action="type", index=None if it is None else it["i"], text=a["value"])
    elif act == "SLIDE":
        (x1, y1), (x2, y2) = a["point1"], a["point2"]
        dx, dy = x2 - x1, y2 - y1
        if abs(dx) > abs(dy) and ((x1 <= 40 and dx > 0) or (x1 >= 960 and dx < 0)):
            d["action"] = "back"                      # жест «назад» від краю екрана
        else:
            d.update(action="swipe", direction=("up" if dy < 0 else "down") if abs(dy) >= abs(dx)
                     else ("left" if dx < 0 else "right"))
    elif act == "AWAKE":
        pkg = resolve_app(a["value"], apps)
        if not pkg:
            raise ValueError(f'app "{a["value"]}" not found; open it by CLICK on its icon')
        d.update(action="open_app", package=pkg)
    elif act == "WAIT":
        d["action"] = "wait"
    elif act == "COMPLETE":
        d.update(action="done", text=a.get("return") or a.get("value") or "готово")
    elif act == "ABORT":
        d.update(action="fail", text=a.get("value") or "модель зупинила завдання")
    else:                                             # INFO: спитати користувача тут нема як
        d.update(action="fail", text=f"модель просить відповідь користувача: {a.get('value', '')}")
    summary = d.pop("_summary")
    d = parse_decision(json.dumps(d, ensure_ascii=False), len(items))
    d["_summary"] = summary
    return d


# -------------------------------------------------------------- виконання ----
def describe(d: dict[str, Any], items: list[dict[str, Any]]) -> str:
    act = d["action"]
    if d.get("index") is not None and act in ("tap", "long_press", "type"):
        it = items[d["index"]]
        tgt = f'[{d["index"]}] "{it["label"] or it["id"] or it["type"]}"'
        secret = bool(it.get("field") and it["field"]["password"])
        return f'{act} {tgt}' + (f' text={"***" if secret else d["text"]!r}' if act == "type" else "")
    if act == "type":
        return f"type text={d['text']!r}"
    if act == "swipe":
        return f"swipe {d['direction']}"
    if act == "open_app":
        return f"open_app {d['package']}"
    return act


def is_search_field(it: Optional[dict[str, Any]]) -> bool:
    return bool(it and it.get("field") and not it["field"]["password"]
                and SEARCH_FIELD_RE.search(f'{it["label"]} {it["id"]}'))


def execute(dev, d: dict[str, Any], items: list[dict[str, Any]]) -> Optional[str]:
    """Виконати дію. Повертає примітку для історії, якщо зроблено щось понад саму дію."""
    act = d["action"]
    if act == "tap":
        humanize.tap(dev, items[d["index"]]["bounds"], delay=False)
    elif act == "long_press":
        x, y = humanize.point_in(items[d["index"]]["bounds"])
        dev.long_click(x, y, random.uniform(0.7, 1.2))
    elif act == "type":
        if d.get("index") is not None:
            humanize.tap(dev, items[d["index"]]["bounds"], delay=False)
            time.sleep(random.uniform(0.5, 0.9))       # клавіатура
        dev.send_keys(clean_dashes(str(d["text"])), clear=True)
        target = items[d["index"]] if d.get("index") is not None else \
            next((it for it in items if it.get("field") and "focused" in it["flags"]), None)
        if is_search_field(target):
            # клавіатури в розмітці немає, тож кнопку «Пошук» на ній модель не натисне - Enter за неї
            time.sleep(random.uniform(0.3, 0.6))
            dev.press("enter")
            return "typed and submitted with Enter (search field)"
    elif act == "swipe":
        dev.swipe_ext(d["direction"], scale=random.uniform(0.5, 0.7))
    elif act == "back":
        dev.press("back")
    elif act == "home":
        dev.press("home")
    elif act == "open_app":
        dev.app_start(d["package"], wait=True)
    elif act == "wait":
        time.sleep(2.0)


def launchable_apps(dev) -> list[str]:
    """Пакети застосунків з іконкою в лаунчері — щоб модель могла відкрити їх напряму."""
    try:
        out = dev.shell("cmd package query-activities --brief -a android.intent.action.MAIN "
                        "-c android.intent.category.LAUNCHER", timeout=15).output
    except Exception:  # noqa: BLE001
        return []
    pk = [ln.strip().split("/")[0] for ln in out.splitlines() if "/" in ln]
    return sorted(dict.fromkeys(p for p in pk if p))[:60]


def read_screen(dev) -> tuple[str, list[dict[str, Any]]]:
    try:
        app = dev.app_current().get("package", "?")
    except Exception:  # noqa: BLE001
        app = "?"
    return app, compact(dev.dump_hierarchy())


def run(dev, goal: str, steps: int = 10, llm: Optional[Callable[[list[dict]], str]] = None,
        out: Callable[[str], None] = print, data: Optional[dict[str, Any]] = None,
        allowed_apps: Optional[list[str]] = None, finish_after_fill: bool = False,
        fmt: Optional[str] = None) -> dict[str, Any]:
    """`data` - дані для полів: {"first_name": "Alex", "email": "...", "password": "..."}.
    Порожні поля, чий плейсхолдер збігається з ключем, агент заповнює САМ (з перевіркою),
    решту екрана веде модель. Паролі моделі не показуються.

    `allowed_apps` - пакети, у які дозволено ВВОДИТИ текст. Якщо не задано, застосунок
    фіксується за першим введенням. Поза дозволеним застосунком введення блокується
    (тапи й навігація - ні, щоб можна було закрити діалог чи повернутись).

    `fmt` - формат спілкування з моделлю: "gelab" або "json". За замовчуванням - за назвою
    MODEL; якщо `llm` підставлено (тести) - "json"."""
    gelab = fmt == "gelab" if fmt else (llm is None and is_gelab(MODEL))
    llm = llm or chat
    gelab_summary = ""                                # історія, яку GELab сам пише після кожного кроку
    data = data or {}
    allowed = list(allowed_apps or [])
    history: list[str] = []
    apps = launchable_apps(dev)
    app, items = read_screen(dev)
    if allowed and app not in allowed:                # старт: відкрити потрібний застосунок
        out(f"Поточний застосунок {app} не дозволений для вводу - відкриваю {allowed[0]}")
        try:
            dev.app_start(allowed[0], wait=True)
            time.sleep(2.0)
            app, items = read_screen(dev)
        except Exception as exc:  # noqa: BLE001
            return _finish(out, "FAILED", 0, f"не вдалося відкрити {allowed[0]}: {exc}")
    size = screen_size(dev, items) if gelab else (0, 0)
    unchanged = bad = done_blocks = repeats = 0
    # GELab навчений на коротких командах: нумерований список завдання подаємо по одному пункту
    subtasks = split_steps(goal) if gelab else [goal]
    sub = 0
    sub_actions: set[str] = set()                     # дії, виконані в поточному підзавданні
    sub_checked = False                               # COMPLETE без потрібної дії вже раз заблоковано
    if len(subtasks) > 1:
        out(f"Завдання розбито на {len(subtasks)} підзавдань; → 1/{len(subtasks)}: {subtasks[0][:100]}")
    last_dec: Optional[tuple[str, str]] = None        # (дія, екран) попереднього рішення - для захисту від циклів
    unverified: dict[str, str] = {}                   # поля, введення в які не підтвердилось
    attempts: dict[str, int] = {}                     # спроб автозаповнення на поле
    used_keys: set[str] = set()                       # ключі даних, що вже вписані й перевірені
    scrolls = 0                                       # автопрокруток у пошуках полів
    for step in range(steps):
        t = time.time()
        app_ok = not allowed or app in allowed
        auto = pick_autofill(items, data, attempts) if (data and app_ok) else None
        auto_key: Optional[str] = None
        scroll_wanted = bool(not auto and data and app_ok and scrolls < 3
                             and any("scroll" in it["flags"] for it in items)
                             and any(_norm_key(k) not in used_keys for k in data))
        if auto:
            idx, key, value = auto
            it = items[idx]
            attempts[it["label"] or it["id"] or str(it["bounds"])] = \
                attempts.get(it["label"] or it["id"] or str(it["bounds"]), 0) + 1
            auto_key = key
            dec = {"action": "type", "index": idx, "text": value,
                   "thought": f"autofill: placeholder {it['label']!r} -> data[{key}]"}
        elif scroll_wanted:                           # поля для решти даних можуть бути нижче на екрані
            scrolls += 1
            left = [k for k in data if _norm_key(k) not in used_keys]
            dec = {"action": "swipe", "direction": "up",
                   "thought": f"autoscroll {scrolls}/3: looking for fields for {', '.join(left)}"}
        else:
            data_done = bool(data) and all(_norm_key(k) in used_keys for k in data)
            try:
                if gelab:
                    dec = gelab_to_decision(llm(build_gelab_messages(
                        subtask_goal(subtasks, sub), app, items, history, size, gelab_summary, bool(data),
                        allowed, data_done)), items, size, apps)
                    gelab_summary = dec.pop("_summary", "") or gelab_summary
                else:
                    dec = parse_decision(llm(build_messages(
                        goal, app, items, history, apps, bool(data), allowed, data_done=data_done)), len(items))
                bad = 0
            except Exception as exc:  # noqa: BLE001 - модель помилилась: кажемо їй і пробуємо ще
                bad += 1
                out(f"[крок {step}] ({time.time() - t:.0f}s) некоректна відповідь моделі: {exc}")
                history.append(f"step {step + 1}: INVALID reply ({exc}); " + (
                    "reply as explain:...<TAB>action:...<TAB>summary:..." if gelab else "answer with valid JSON"))
                if bad >= 3:
                    return _finish(out, "FAILED", step + 1, "модель тричі поспіль дала некоректну відповідь")
                continue
        llm_s = time.time() - t
        what = describe(dec, items)
        out(f"[крок {step}] ({llm_s:.0f}s) app={app} дія={what} | думка={dec.get('thought', '')[:160]!r}")
        cur = (what, signature(items))
        # чекати можна довго, а done/fail мають власні перевірки нижче
        repeats = repeats + 1 if (cur == last_dec and dec["action"] not in ("wait", "done", "fail")) else 1
        last_dec = cur
        if repeats >= REPEAT_FAIL:
            report_fields(out, items)
            return _finish(out, "FAILED", step + 1, f"агент застряг: {repeats} разів поспіль {what}")
        if repeats >= REPEAT_BLOCK and dec["action"] != "swipe":     # прокрутка - лише ліміт REPEAT_FAIL
            foc = next((it for it in items if it.get("field") and "focused" in it["flags"]), None)
            msg = (f"BLOCKED: {what} was already done {repeats - 1} times on this same screen and changed nothing. "
                   "Choose a DIFFERENT action" + (" - the input field is focused, so TYPE the text now" if foc else "") + ".")
            out(f"    ⛔ {msg}")
            history.append(f"step {step + 1}: {what} -> {msg}")
            continue
        if dec["action"] == "type":
            try:                                      # актуальний застосунок просто зараз, а не знімок кроку
                app = dev.app_current().get("package", app)
            except Exception:  # noqa: BLE001
                pass
            if not allowed:
                allowed.append(app)                   # застосунок для вводу фіксується за першим введенням
                out(f"    🔒 введення дозволено лише в {app}")
            tgt = items[dec["index"]] if dec.get("index") is not None else None
            tkey = (tgt["label"] or tgt["id"] or str(tgt["bounds"])) if tgt else ""
            if GUARD and not auto and tgt and tgt.get("field") and tgt["field"]["filled"]                     and tkey not in unverified:
                msg = (f'BLOCKED type: field "{tkey}" is already {field_state(tgt)}. Do not overwrite '
                       f"existing values; fill a different, EMPTY field or finish with done.")
                out(f"    ⛔ {msg}")
                history.append(f"step {step + 1}: {what} -> {msg}")
                continue
            if GUARD and not auto and not text_authorized(str(dec.get("text", "")), goal, data, tgt):
                msg = ("BLOCKED type: this text is not in the task and not in the known data - do not invent "
                       "values. Skip this field or finish with done.")
                out(f"    ⛔ {msg}")
                history.append(f"step {step + 1}: {what} -> {msg}")
                continue
            if app not in allowed:
                msg = (f"BLOCKED type: current app is {app}, text may be typed ONLY in {', '.join(allowed)}. "
                       f'Go back (back/home) or use open_app with package "{allowed[0]}".')
                out(f"    ⛔ {msg}")
                history.append(f"step {step + 1}: {what} -> {msg}")
                continue
        if dec["action"] == "done" and GUARD and unverified and done_blocks < 2:
            done_blocks += 1
            msg = ("BLOCKED done: these fields were NOT verified: "
                   + "; ".join(unverified.values()) + ". Fix them (type the right value into the right field) or use fail.")
            out(f"    ⛔ {msg}")
            history.append(f"step {step + 1}: done -> {msg}")
            continue
        if dec["action"] == "done" and gelab and GUARD and not sub_checked:
            need = missing_action(subtasks[sub], sub_actions)
            if need:                                  # «прокрути донизу» -> COMPLETE без жодного свайпу
                sub_checked = True
                msg = (f"BLOCKED COMPLETE: this step requires {need}, but no such action was performed yet. "
                       f"Do it now with action:{need}.")
                out(f"    ⛔ {msg}")
                history.append(f"step {step + 1}: COMPLETE -> {msg}")
                continue
        if dec["action"] == "done" and WAIT_RE.search(subtasks[sub]):
            time.sleep(3.0)                           # «зачекай, поки завантажиться» - справді чекаємо
            app, items = read_screen(dev)
        if dec["action"] == "done" and sub < len(subtasks) - 1:
            # підзавдання виконано - даємо моделі наступне (вся задача ще не завершена)
            out(f"    ✔ підзавдання {sub + 1}/{len(subtasks)} виконано: {subtasks[sub][:80]}")
            sub += 1
            sub_actions, sub_checked, gelab_summary = set(), False, ""
            history.clear()                           # інакше модель повторює «COMPLETED» з історії
            out(f"    → підзавдання {sub + 1}/{len(subtasks)}: {subtasks[sub][:100]}")
            continue
        if dec["action"] == "done":
            report_fields(out, items)
            if GUARD and unverified:
                return _finish(out, "FAILED", step + 1,
                               "поля не пройшли перевірку: " + "; ".join(unverified.values()))
            return _finish(out, "FINISHED", step + 1, dec.get("text") or "готово")
        if dec["action"] == "fail":
            report_fields(out, items)
            return _finish(out, "FAILED", step + 1, dec.get("text") or "модель здалась")
        if step:
            humanize.pause()                          # 0.5-3 с між діями
        gal = gallery_redirect(dec, items)
        if gal:                                       # плитки галереї модель не тапає: фото обирає система
            kind, val = gal
            if kind == "block":
                out(f"    ⛔ {val}")
                history.append(f"step {step + 1}: {what} -> {val}")
                continue
            out(f"    🖼 галерея: фото обирає система - найновіше [{val}] {items[val]['label'][:60]!r}")
            dec = {"action": "tap", "index": val, "thought": dec.get("thought", "")}
            what = describe(dec, items) + " (newest photo, chosen by the system)"
        blocked = guard_block(dec, items)
        if blocked:                                   # кнопка відправки при порожніх полях
            out(f"    ⛔ {blocked}")
            history.append(f"step {step + 1}: {what} -> {blocked}")
            continue
        before = signature(items)
        target = items[dec["index"]] if dec["action"] == "type" and dec.get("index") is not None else None
        try:
            extra = execute(dev, dec, items)
        except Exception as exc:  # noqa: BLE001
            history.append(f"step {step + 1}: {what} -> ERROR {exc}")
            out(f"    помилка виконання: {exc}")
            continue
        sub_actions.add(dec["action"])
        time.sleep(1.0)                               # дати екрану оновитись
        app, items = read_screen(dev)
        changed = signature(items) != before
        unchanged = 0 if changed else unchanged + 1
        note = "screen changed" if changed else "screen did NOT change"
        if unchanged >= 2:
            note += " (several times in a row: try a different action)"
        if extra:                                     # пошук відправлено: поле вже інше, звіряти нема з чим
            note = f"{extra}; {note}"
            out(f"    ↵ {extra}")
        elif target is not None and target.get("field"):
            ok, detail = verify_typed(items, target, str(dec["text"]))
            out(f"    {'✔' if ok else '✖'} перевірка поля: {detail}")
            key = target["label"] or target["id"] or str(target["bounds"])
            if ok:
                unverified.pop(key, None)
                if auto_key:
                    used_keys.add(_norm_key(auto_key))
                    scrolls = 0
            else:
                unverified[key] = detail
            note = f"{'VERIFIED' if ok else 'NOT VERIFIED - type it again'}: {detail}"
        history.append(f"step {step + 1}: {what} -> {note}")
        if finish_after_fill and data and not unverified and all(_norm_key(k) in used_keys for k in data):
            report_fields(out, items)                 # усі дані вписані й перевірені - форма готова
            return _finish(out, "FINISHED", step + 1, "усі дані вписані й перевірені")
    report_fields(out, items)
    return _finish(out, "MAX_STEPS", steps, "вичерпано ліміт кроків")


def report_fields(out: Callable[[str], None], items: list[dict[str, Any]]) -> None:
    """Підсумок: стан кожного поля вводу на останньому екрані."""
    rows = [f"{it['label'] or it['id'] or 'field'}={field_state(it)}" for it in items if it.get("field")]
    if rows:
        out("Поля: " + "; ".join(rows))


def _finish(out: Callable[[str], None], status: str, n: int, msg: str) -> dict[str, Any]:
    out(f"Підсумок: статус={status} кроків={n} повідомлення={msg}")
    return {"status": status, "steps": n, "message": msg}


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description="AI-агент лише по розмітці екрана (Colibrì)")
    ap.add_argument("goal", nargs="?", help="завдання природною мовою")
    ap.add_argument("--steps", type=int, default=10)
    ap.add_argument("--dump", action="store_true", help="лише показати елементи екрана")
    ap.add_argument("--data", help='JSON з даними для полів: {"first_name":"Alex","email":"a@b.c"}')
    ap.add_argument("--data-file", help="файл JSON з даними для полів")
    ap.add_argument("--finish-after-fill", action="store_true",
                    help="завершити, щойно всі дані з --data вписані й перевірені")
    ap.add_argument("--app", action="append", default=[],
                    help="пакет, у який дозволено вводити текст (можна кілька; без нього - перший застосунок введення)")
    a = ap.parse_args()
    field_data: dict = {}
    if a.data_file:
        field_data = json.load(open(a.data_file, encoding="utf-8"))
    elif a.data or os.environ.get("UI_AGENT_DATA"):
        field_data = json.loads(a.data or os.environ["UI_AGENT_DATA"])
    import uiautomator2 as u2

    device = u2.connect(SERIAL)
    if a.dump:
        app_, items_ = read_screen(device)
        print(f"app={app_} елементів={len(items_)}\n{render(items_)}")
        sys.exit(0)
    if not a.goal:
        ap.error("потрібне завдання або --dump")
    apps_cli = a.app or [x for x in os.environ.get("UI_AGENT_APPS", "").split(",") if x.strip()]
    try:                                              # одразу ясно, якщо Colibrì не запущений
        shown, backend = local_llm.describe(MODEL)
    except RuntimeError as exc:
        _finish(lambda s: print(s, flush=True), "FAILED", 0, str(exc))
        sys.exit(1)
    print(f"goal={a.goal!r} model={shown} serial={SERIAL} ({backend}, лише розмітка{', формат GELab' if is_gelab(MODEL) else ''}) ключі даних={sorted(field_data)} застосунки={apps_cli or 'за першим введенням'}", flush=True)
    res = run(device, a.goal, a.steps, out=lambda s: print(s, flush=True), data=field_data,
              allowed_apps=[x.strip() for x in apps_cli],
              finish_after_fill=a.finish_after_fill or os.environ.get("UI_AGENT_FINISH_AFTER_FILL") == "1")
    if local_llm.usage_line():
        print(local_llm.usage_line(), flush=True)
    sys.exit(0 if res["status"] == "FINISHED" else 1)
