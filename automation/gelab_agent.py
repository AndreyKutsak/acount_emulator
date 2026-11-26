"""
Адаптер GELab-Zero-4B для mobile_agent.py (режим vision).

Той самий Environment з mobile-use (ADB, скриншоти, дії) і той самий формат журналу
для панелі, але промпт, формат дій і координати 0-1000 - рідні для GELab. Вбудований
у mobile-use "Qwen"-агент для цієї моделі не підходить: вона навчена на власному форматі
`action:CLICK<TAB>point:x,y`.

Модель: hf.co/bartowski/stepfun-ai_GELab-Zero-4B-preview-GGUF:Q4_K_M (ollama list).
Промпт і розбір відповіді відтворені з https://github.com/stepfun-ai/gelab-zero
(copilot_tools/parser_0920_summary.py).

Змінні: OLLAMA_URL (/v1 відкидається), GELAB_CTX=4096, GELAB_NUM_GPU=99.
Контекст 4096 і num_gpu=99 потрібні, щоб на GTX 1660 Ti 6 ГБ модель повністю лежала на GPU:
із 8192 частина шарів іде на CPU. Тому викликаємо нативний /api/chat (через /v1 options ігноруються).
"""
from __future__ import annotations

import base64
import io
import os
import re
import time
from collections import OrderedDict
from typing import Any, Callable, Optional

OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434/v1")
OLLAMA_HOST = re.sub(r"/v1/?$", "", OLLAMA_URL).rstrip("/")
NUM_CTX = int(os.environ.get("GELAB_CTX", "4096"))
NUM_GPU = int(os.environ.get("GELAB_NUM_GPU", "99"))
SAME_ACTION_LIMIT = 3          # стільки однакових дій поспіль = агент застряг

TASK_DEFINE_PROMPT = """你是一个手机 GUI-Agent 操作专家，你需要根据用户下发的任务、手机屏幕截图和交互操作的历史记录，借助既定的动作空间与手机进行交互，从而完成用户的任务。
请牢记，手机屏幕坐标系以左上角为原点，x轴向右，y轴向下，取值范围均为 0-1000。

# 行动原则：

1. 你需要明确记录自己上一次的action，如果是滑动，不能超过5次。
2. 你需要严格遵循用户的指令，如果你和用户进行过对话，需要更遵守最后一轮的指令

# Action Space:

在 Android 手机的场景下，你的动作空间包含以下9类操作，所有输出都必须遵守对应的参数要求：
1. CLICK：点击手机屏幕坐标，需包含点击的坐标位置 point。
例如：action:CLICK\tpoint:x,y
2. TYPE：在手机输入框中输入文字，需包含输入内容 value、输入框的位置 point。
例如：action:TYPE\tvalue:输入内容\tpoint:x,y
3. COMPLETE：任务完成后向用户报告结果，需包含报告的内容 value。
例如：action:COMPLETE\treturn:完成任务后向用户报告的内容
4. WAIT：等待指定时长，需包含等待时间 value（秒）。
例如：action:WAIT\tvalue:等待时间
5. AWAKE：唤醒指定应用，需包含唤醒的应用名称 value。
例如：action:AWAKE\tvalue:应用名称
6. INFO：询问用户问题或详细信息，需包含提问内容 value。
例如：action:INFO\tvalue:提问内容
7. ABORT：终止当前任务，仅在当前任务无法继续执行时使用，需包含 value 说明原因。
例如：action:ABORT\tvalue:终止任务的原因
8. SLIDE：在手机屏幕上滑动，滑动的方向不限，需包含起点 point1 和终点 point2。
例如：action:SLIDE\tpoint1:x1,y1\tpoint2:x2,y2
9. LONGPRESS：长按手机屏幕坐标，需包含长按的坐标位置 point。
例如：action:LONGPRESS\tpoint:x,y
"""

_TAIL_PROMPT = """

在执行操作之前，请务必回顾你的历史操作记录和限定的动作空间，先进行思考和解释然后输出动作空间和对应的参数：
1. 思考（THINK）：在 <THINK> 和 </THINK> 标签之间。
2. 解释（explain）：在动作格式中，使用 explain: 开头，简要说明当前动作的目的和执行方式。
在执行完操作后，请输出执行完当前步骤后的新历史总结。
输出格式示例：
<THINK> 思考的内容 </THINK>
explain:解释的内容\taction:动作空间和对应的参数\tsummary:执行完当前步骤后的新历史总结
"""

_POINT_KEYS = ("point", "point1", "point2")


# ------------------------------------------------------------ промпт і розбір ----
def build_prompt(goal: str, summary: str = "") -> str:
    """Текст запиту (скриншот передається окремо, у полі images)."""
    history = summary.strip() or "暂无历史操作"
    return (TASK_DEFINE_PROMPT
            + f"\n已知用户指令为：{goal}指令结束\n\n已知已经执行过的历史动作如下：{history}\n当前手机屏幕截图如下：\n"
            + _TAIL_PROMPT)


def parse_action(raw: str) -> "OrderedDict[str, Any]":
    """Розбір `<THINK>..</THINK>\nexplain:..\taction:..\tpoint:x,y\tsummary:..`."""
    s = (raw or "").strip()
    s = (s.replace("<TINK>", "<THINK>").replace("</TINK>", "</THINK>")
          .replace("<think>", "<THINK>").replace("</think>", "</THINK>"))
    # квантизований GGUF інколи пише <THIN> замість <THINK> (відомий збій з README GELab)
    s = re.sub(r"<\s*/?\s*THINK?\s*>",lambda m: "</THINK>" if "/" in m.group() else "<THINK>", s, flags=re.I)
    try:
        cot = s.split("<THINK>")[1].split("</THINK>")[0].strip()
        kv_part = s.split("</THINK>")[1].strip()
    except IndexError:                      # без тегів: уся відповідь - пари ключ:значення
        cot, kv_part = "", s
    act: "OrderedDict[str, Any]" = OrderedDict(cot=cot)
    for kv in (p.strip() for p in kv_part.split("\t") if p.strip()):
        if ":" not in kv:
            continue
        key, value = (x.strip() for x in kv.split(":", 1))
        if key in _POINT_KEYS:
            nums = re.findall(r"-?\d+", value)
            if len(nums) < 2:
                raise ValueError(f"не розібрано координати {key}={value!r}")
            act[key] = [int(nums[0]), int(nums[1])]
        else:
            act[key] = value
    if "action" not in act:
        raise ValueError(f"у відповіді немає action: {s[:160]!r}")
    act["action"] = act["action"].upper()
    return act


def px(point: list[int], width: int, height: int) -> tuple[int, int]:
    """0-1000 -> пікселі екрана (з обмеженням, щоб не вийти за межі)."""
    x = min(max(point[0], 0), 1000) * width // 1000
    y = min(max(point[1], 0), 1000) * height // 1000
    return min(x, width - 1), min(y, height - 1)


def validate(act: dict[str, Any]) -> None:
    a = act["action"]
    need = {"CLICK": ("point",), "LONGPRESS": ("point",), "SLIDE": ("point1", "point2"),
            "TYPE": ("value",), "AWAKE": ("value",), "WAIT": (), "COMPLETE": (), "INFO": (), "ABORT": ()}
    if a not in need:
        raise ValueError(f"невідома дія {a!r}")
    for k in need[a]:
        if k not in act:
            raise ValueError(f"{a} без {k}")


# ----------------------------------------------------------------- модель ----
def ollama_chat(model: str, prompt: str, png_b64: str) -> str:
    import requests

    body = {
        "model": model, "stream": False, "keep_alive": "5m",
        "messages": [{"role": "user", "content": prompt, "images": [png_b64]}],
        "options": {"temperature": 0.1, "num_ctx": NUM_CTX, "num_gpu": NUM_GPU, "num_predict": 512},
    }
    last: Optional[Exception] = None
    for attempt in range(3):
        try:
            r = requests.post(f"{OLLAMA_HOST}/api/chat", json=body, timeout=600)
            if r.status_code >= 500 and attempt < 2:
                last = RuntimeError(f"Ollama {r.status_code}: {r.text[:120]}")
                time.sleep(3 * (attempt + 1))
                continue
            if r.status_code >= 400:
                raise RuntimeError(f"Ollama {r.status_code}: {r.text[:200]}")
            return r.json().get("message", {}).get("content", "")
        except (requests.ConnectionError, requests.Timeout) as exc:
            last = exc
            time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"Ollama недоступна: {last}")


def png_b64(img) -> str:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


# --------------------------------------------------------------- виконання ----
def _type_text(env, text: str) -> None:
    from mobile_use.scheme import Action

    if text.isascii():                      # `input text`: пробіл має бути %s
        env._d.shell(["input", "text", text.replace(" ", "%s")])
        time.sleep(env.wait_after_action_seconds)
    else:                                   # кирилиця/китайська: mobile-use через ADBKeyboard
        env.execute_action(Action(name="type", parameters={"text": text}))


def _find_package(env, name: str) -> Optional[str]:
    token = re.sub(r"[^a-z0-9]", "", name.lower())
    if not token:
        return None
    out = env._d.shell("pm list packages -3")
    for line in out.splitlines():
        pkg = line.replace("package:", "").strip()
        if token in re.sub(r"[^a-z0-9]", "", pkg.lower()):
            return pkg
    return None


def execute(env, act: dict[str, Any], width: int, height: int) -> Optional[str]:
    """Виконати дію на пристрої. Повертає None або текст-результат (для COMPLETE/INFO/ABORT)."""
    from mobile_use.scheme import Action

    a = act["action"]
    if a == "CLICK":
        x, y = px(act["point"], width, height)
        env.execute_action(Action(name="click", parameters={"coordinate": [x, y]}))
    elif a == "LONGPRESS":
        x, y = px(act["point"], width, height)
        env.execute_action(Action(name="long_press", parameters={"coordinate": [x, y], "time": 1.0}))
    elif a == "SLIDE":
        x1, y1 = px(act["point1"], width, height)
        x2, y2 = px(act["point2"], width, height)
        env.execute_action(Action(name="swipe", parameters={"coordinate": [x1, y1], "coordinate2": [x2, y2]}))
    elif a == "TYPE":
        if "point" in act:                  # спершу фокус на поле
            x, y = px(act["point"], width, height)
            env.execute_action(Action(name="click", parameters={"coordinate": [x, y]}))
            time.sleep(0.8)
        _type_text(env, act["value"])
    elif a == "AWAKE":
        pkg = _find_package(env, act["value"])
        env.execute_action(Action(name="open", parameters={"text": pkg or act["value"]}))
    elif a == "WAIT":
        try:
            secs = float(re.findall(r"[\d.]+", act.get("value", "2"))[0])
        except (IndexError, ValueError):
            secs = 2.0
        env.execute_action(Action(name="wait", parameters={"time": min(max(secs, 1.0), 15.0)}))
    elif a == "COMPLETE":
        return act.get("return") or act.get("value") or ""
    elif a in ("INFO", "ABORT"):
        return act.get("value") or ""
    return None


# ------------------------------------------------------------------- цикл ----
def run(env, goal: str, steps: int, model: str,
        llm: Optional[Callable[[str, str, str], str]] = None,
        out: Callable[[str], None] = lambda s: print(s, flush=True)) -> int:
    """0 - завдання виконано (COMPLETE), 1 - ні."""
    llm = llm or ollama_chat
    width, height = env.window_size
    summary, last_sig, same = "", None, 0
    for n in range(1, steps + 1):
        state = env.get_state()
        t0 = time.time()
        try:
            raw = llm(model, build_prompt(goal, summary), png_b64(state.pixels))
            act = parse_action(raw)
            validate(act)
        except (ValueError, RuntimeError) as exc:
            out(f"[крок {n}] помилка моделі: {exc}")
            if isinstance(exc, RuntimeError):
                out(f"Підсумок: статус=FAILED кроків={n} повідомлення={exc}")
                return 1
            continue                         # неправильний формат: пробуємо ще раз на новому скриншоті
        a = act["action"]
        out(f"[крок {n}] дія={a} {act.get('point') or act.get('point1') or act.get('value') or ''} "
            f"| думка={(act.get('explain') or act['cot'])[:200]!r} ({time.time() - t0:.0f} с)")
        sig = (a, tuple(act.get("point") or ()), act.get("value"))
        same = same + 1 if sig == last_sig else 1
        last_sig = sig
        if same >= SAME_ACTION_LIMIT:
            out(f"Підсумок: статус=FAILED кроків={n} повідомлення=агент застряг: {a} повторюється {same} рази")
            return 1
        res = execute(env, act, width, height)
        if a == "COMPLETE":
            out(f"Підсумок: статус=FINISHED кроків={n} повідомлення={res}")
            return 0
        if a in ("INFO", "ABORT"):
            out(f"Підсумок: статус=FAILED кроків={n} повідомлення="
                f"{'модель просить відповідь користувача: ' if a == 'INFO' else ''}{res}")
            return 1
        summary = act.get("summary", summary)
    out(f"Підсумок: статус=MAX_STEPS кроків={steps} повідомлення=ліміт кроків вичерпано")
    return 1
