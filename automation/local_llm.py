"""
Модель для AI-агентів: Claude API (Haiku) або локальний Colibrì.

Яка модель - вирішує назва: "claude-..." - Claude API (офіційний SDK anthropic), "deepseek-..." -
веб-версія DeepSeek через розширення Chrome (extension/, черга в deepseek_relay.py; лише текст, без
зображень), будь-яка інша або порожньо - Colibrì. За замовчуванням - AGENT_MODEL з automation/.env; поле моделі в панелі,
UI_AGENT_MODEL чи MOBILEUSE_MODEL її перекривають.

automation/.env (у git не потрапляє):
    AGENT_MODEL=claude-haiku-5-5      порожньо - модель, яку обслуговує Colibrì
    ANTHROPIC_API_KEY=sk-ant-...      ключ Claude API

Claude: роздуми вимкнено (крок агента - короткий JSON), temperature не передається (Haiku 5.5
приймає лише стандартне значення). Токени й вартість рахуються в USAGE і друкуються в кінці.

Colibrì - локальний сервер з OpenAI-сумісним API (http://127.0.0.1:8790, /v1/chat/completions).
Модель за замовчуванням - та, яку Colibrì зараз обслуговує (/v1/models). Особливості
(перевірено з inkling-2-mini-colibri, 02.12.2026):
- `max_tokens` кладе рушій на перезапуск - ліміт лише через `max_completion_tokens`;
- `response_format` (JSON-схема) не підтримується - JSON просимо промптом і розбираємо самі;
- `enable_thinking: false` - без роздумів: на CPU кожен токен відповіді коштує ~1 с.

Змінні: AGENT_MODEL, ANTHROPIC_API_KEY, COLIBRI_URL=http://127.0.0.1:8790, COLIBRI_MODEL.
"""
from __future__ import annotations

import os
import re
import time
from pathlib import Path
from typing import Any, Optional

ENV_FILE = Path(__file__).with_name(".env")


_env_loaded = False


def _load_env() -> None:
    """automation/.env -> змінні середовища (уже задані в процесі не перекриваються).
    Ліниво, лише в процесі агента: міст імпортує модуль заради списку моделей, і якби .env
    потрапив у його середовище, агенти успадкували б застарілі значення."""
    global _env_loaded
    if _env_loaded:
        return
    _env_loaded = True
    try:
        from dotenv import load_dotenv
    except ImportError:
        return
    load_dotenv(ENV_FILE, override=False)
    if os.environ.get("ANTHROPIC_API_KEY") == "":      # порожній рядок у .env - як ключа немає
        del os.environ["ANTHROPIC_API_KEY"]


COLIBRI_URL = os.environ.get("COLIBRI_URL", "http://127.0.0.1:8790").rstrip("/")
TIMEOUT = 900          # с: на рівні «диск» крок агента триває хвилину-дві, скриншот - довше
# $ за 1M токенів (вхід, вихід); Haiku 5.5 - для запитів до 100K токенів
PRICES = {"claude-haiku-5-5": (0.10, 0.50)}
USAGE = {"requests": 0, "input": 0, "output": 0}

_model_cache: dict[str, str] = {}
_claude_client = None


def default_model(*env_names: str) -> str:
    """Перша непорожня з переданих змінних, далі AGENT_MODEL; "" - модель Colibrì."""
    _load_env()
    for name in (*env_names, "AGENT_MODEL"):
        if (os.environ.get(name) or "").strip():
            return os.environ[name].strip()
    return ""


def is_claude(model: Optional[str]) -> bool:
    return (model or "").strip().lower().startswith("claude-")


def is_deepseek(model: Optional[str]) -> bool:
    return (model or "").strip().lower().startswith("deepseek-")


def chat(messages: list[dict], model: Optional[str] = None, max_tokens: int = 300) -> str:
    """Відповідь моделі на повідомлення у форматі OpenAI (system/user, текст і image_url)."""
    if is_claude(model):
        return claude_chat(messages, model, max_tokens)
    if is_deepseek(model):
        return deepseek_chat(messages, model)
    return colibri_chat(messages, model or None, max_tokens=max_tokens, temperature=0.1)


def describe(model: Optional[str]) -> tuple[str, str]:
    """(назва моделі, звідки) для журналу; RuntimeError - якщо модель недоступна."""
    _load_env()
    if is_claude(model):
        return model, "Claude API" + ("" if os.environ.get("ANTHROPIC_API_KEY") else ", ключ не задано")
    if is_deepseek(model):
        return model, f"DeepSeek через розширення Chrome (міст {DEEPSEEK_RELAY_URL})"
    return colibri_model(model or None), f"Colibrì {COLIBRI_URL}"


CLAUDE_MODELS = (("claude-haiku-5-5", "Claude Haiku 5.5"),)
# Режим вибирає розширення: швидка / з мисленням (DeepThink) / експертна модель веб-чату
DEEPSEEK_MODELS = (("deepseek-chat", "DeepSeek швидка"), ("deepseek-reasoner", "DeepSeek з мисленням"),
                   ("deepseek-expert", "DeepSeek експертна"))
# Черга запитів живе в мості (deepseek_relay.py); агенти - окремі процеси й ходять до неї по HTTP
DEEPSEEK_RELAY_URL = os.environ.get(
    "DEEPSEEK_RELAY_URL", f"http://127.0.0.1:{os.environ.get('ANDROID_BRIDGE_PORT', '8900')}").rstrip("/")
DEEPSEEK_TIMEOUT = 300   # с: режим мислення відповідає довго


def _env_file_values() -> dict[str, str]:
    """Свіже читання automation/.env (міст живе довго, а ключ вписують пізніше)."""
    try:
        from dotenv import dotenv_values
    except ImportError:
        return {}
    return {k: v or "" for k, v in dotenv_values(ENV_FILE).items()} if ENV_FILE.exists() else {}


def available_models() -> dict[str, Any]:
    """Моделі для вибору в панелі: {"default": "...", "models": [{id, label, ready, hint}]}.
    Claude - готова, якщо є ключ; Colibrì - моделі, які він зараз обслуговує."""
    env = _env_file_values()
    key = os.environ.get("ANTHROPIC_API_KEY") or env.get("ANTHROPIC_API_KEY")
    models: list[dict[str, Any]] = [
        {"id": mid, "label": f"{name} · хмара", "provider": "claude", "ready": bool(key),
         "hint": "" if key else f"додайте ANTHROPIC_API_KEY у {ENV_FILE}"}
        for mid, name in CLAUDE_MODELS]
    try:
        import requests

        data = requests.get(f"{COLIBRI_URL}/v1/models", timeout=3).json().get("data") or []
        models += [{"id": m["id"], "label": f"Colibrì: {m['id']} · локально", "provider": "colibri",
                    "ready": True, "hint": ""} for m in data]
        if not data:
            raise RuntimeError("модель не завантажена")
    except Exception as exc:  # noqa: BLE001 - Colibrì не запущений чи без моделі
        models.append({"id": "", "label": "Colibrì · локально", "provider": "colibri", "ready": False,
                       "hint": f"Colibrì недоступний на {COLIBRI_URL}: {str(exc)[:80]}"})
    try:                       # у процесі моста черга одна, тож стан розширення відомий напряму
        import deepseek_relay
        ds_ready = deepseek_relay.RELAY.connected()
    except ImportError:        # fastapi недоступний у цьому процесі
        ds_ready = False
    ds_hint = ("" if ds_ready else "розширення «DeepSeek чат» не підключене: відкрийте Chrome із ним "
               "і увійдіть на chat.deepseek.com")
    models += [{"id": mid, "label": f"{name} · через розширення Chrome", "provider": "deepseek",
                "ready": ds_ready, "hint": ds_hint} for mid, name in DEEPSEEK_MODELS]
    default = (env.get("AGENT_MODEL") if "AGENT_MODEL" in env else os.environ.get("AGENT_MODEL", "")).strip()
    return {"default": default, "models": models}


def usage_line() -> str:
    """Підсумок витрат за процес (лише якщо були запити до Claude)."""
    if not USAGE["requests"]:
        return ""
    model = USAGE.get("model", "")
    line = f"Токени Claude: запитів={USAGE['requests']} вхід={USAGE['input']} вихід={USAGE['output']}"
    if model in PRICES:
        pin, pout = PRICES[model]
        line += f" вартість≈${(USAGE['input'] * pin + USAGE['output'] * pout) / 1e6:.4f}"
    return line


# ------------------------------------------------------------------ Claude ----
def _to_claude(messages: list[dict]) -> tuple[str, list[dict]]:
    """OpenAI-повідомлення -> (system, messages Claude): image_url data:... -> блок image base64."""
    system: list[str] = []
    out: list[dict] = []
    for m in messages:
        content = m.get("content")
        if m.get("role") == "system":
            system.append(content if isinstance(content, str)
                          else "\n".join(p.get("text", "") for p in content if p.get("type") == "text"))
            continue
        if isinstance(content, list):
            blocks = []
            for p in content:
                if p.get("type") == "text":
                    blocks.append({"type": "text", "text": p["text"]})
                elif p.get("type") == "image_url":
                    url = p["image_url"]["url"] if isinstance(p["image_url"], dict) else p["image_url"]
                    mt = re.match(r"data:(image/[\w.+-]+);base64,(.*)", url, re.S)
                    if not mt:
                        raise ValueError("Claude: підтримуються лише зображення base64 (data:image/...)")
                    blocks.append({"type": "image", "source": {"type": "base64", "media_type": mt.group(1),
                                                               "data": mt.group(2)}})
            content = blocks
        out.append({"role": "assistant" if m.get("role") == "assistant" else "user", "content": content})
    return "\n\n".join(s for s in system if s), out


def _claude():
    global _claude_client
    _load_env()
    if _claude_client is None:
        import anthropic

        _claude_client = anthropic.Anthropic(max_retries=4, timeout=120.0)
    return _claude_client


def claude_chat(messages: list[dict], model: str, max_tokens: int = 300,
                stop: Optional[list[str]] = None) -> str:
    """Текст відповіді Claude. Помилки API -> RuntimeError з поясненням (повтори 429/5xx робить SDK)."""
    import anthropic

    system, msgs = _to_claude(messages)
    kwargs: dict[str, Any] = {"model": model, "max_tokens": max_tokens, "messages": msgs,
                              "thinking": {"type": "disabled"}}
    if system:
        kwargs["system"] = system
    if stop:
        kwargs["stop_sequences"] = stop
    try:
        r = _claude().messages.create(**kwargs)
    except anthropic.AuthenticationError as exc:
        raise RuntimeError(f"Claude: ключ ANTHROPIC_API_KEY недійсний або не заданий ({ENV_FILE})") from exc
    except anthropic.APIStatusError as exc:
        raise RuntimeError(f"Claude {exc.status_code}: {exc.message}") from exc
    except anthropic.APIConnectionError as exc:
        raise RuntimeError(f"Claude недоступний: {exc}") from exc
    except (TypeError, anthropic.AnthropicError) as exc:   # напр. SDK не знайшов жодних облікових даних
        raise RuntimeError(f"Claude: додайте ANTHROPIC_API_KEY у {ENV_FILE} ({exc})") from exc
    USAGE["requests"] += 1
    USAGE["input"] += r.usage.input_tokens
    USAGE["output"] += r.usage.output_tokens
    USAGE["model"] = model
    if r.stop_reason == "refusal":
        cat = getattr(r.stop_details, "category", None) if r.stop_details else None
        raise RuntimeError(f"Claude відмовився відповідати (категорія {cat})")
    return "".join(b.text for b in r.content if b.type == "text")


# ---------------------------------------------------------------- DeepSeek ----
def deepseek_prompt(messages: list[dict]) -> str:
    """Повідомлення OpenAI -> один текст: веб-чат DeepSeek приймає лише рядок, історію ми не ведемо."""
    turns = [m for m in messages if m.get("role") != "system"]
    parts: list[str] = []
    for m in messages:
        content = m.get("content")
        if isinstance(content, list):
            if any(p.get("type") == "image_url" for p in content):
                raise ValueError("DeepSeek через розширення не приймає зображень: оберіть режим агента "
                                 "по розмітці екрана або іншу модель")
            content = "\n".join(p.get("text", "") for p in content if p.get("type") == "text")
        role = m.get("role")
        if role == "system" or len(turns) == 1:
            parts.append(content)
        else:
            parts.append(f"{'Assistant' if role == 'assistant' else 'User'}:\n{content}")
    return "\n\n".join(parts)


def deepseek_chat(messages: list[dict], model: str, timeout: float = DEEPSEEK_TIMEOUT) -> str:
    """Текст відповіді DeepSeek: запит іде в чергу моста, виконує його розширення Chrome."""
    import requests

    prompt = deepseek_prompt(messages)
    try:
        r = requests.post(f"{DEEPSEEK_RELAY_URL}/deepseek/chat", headers={"X-DeepSeek-Relay": "1"},
                          json={"prompt": prompt, "model": model, "timeout": timeout}, timeout=timeout + 30)
    except requests.RequestException as exc:
        raise RuntimeError(f"DeepSeek: міст недоступний на {DEEPSEEK_RELAY_URL}: {exc}") from exc
    if r.status_code >= 400:
        try:
            detail = r.json().get("detail") or r.text
        except ValueError:
            detail = r.text
        raise RuntimeError(f"DeepSeek: {str(detail)[:300]}")
    return r.json().get("text") or ""


# ----------------------------------------------------------------- Colibrì ----
def colibri_model(model: Optional[str] = None) -> str:
    """Назва моделі: явна, з COLIBRI_MODEL або перша з /v1/models."""
    if model:
        return model
    if os.environ.get("COLIBRI_MODEL"):
        return os.environ["COLIBRI_MODEL"]
    if COLIBRI_URL not in _model_cache:
        import requests

        try:
            data = requests.get(f"{COLIBRI_URL}/v1/models", timeout=10).json().get("data") or []
        except (requests.RequestException, ValueError) as exc:
            raise RuntimeError(f"Colibrì недоступний на {COLIBRI_URL}: {exc}") from exc
        if not data:
            raise RuntimeError(f"Colibrì на {COLIBRI_URL} не обслуговує жодної моделі")
        _model_cache[COLIBRI_URL] = data[0]["id"]
    return _model_cache[COLIBRI_URL]


def colibri_body(messages: list[dict], model: Optional[str] = None, max_tokens: int = 300,
                 temperature: float = 0.1) -> dict[str, Any]:
    return {
        "model": colibri_model(model), "messages": messages, "temperature": temperature,
        "max_completion_tokens": max_tokens, "enable_thinking": False, "stream": False,
    }


def colibri_chat(messages: list[dict], model: Optional[str] = None, max_tokens: int = 300,
                 temperature: float = 0.1) -> str:
    """Текст відповіді. Повтори: рушій перезапускається (5xx), черга зайнята (429), обрив зв'язку."""
    import requests

    body = colibri_body(messages, model, max_tokens, temperature)
    last: Optional[Exception] = None
    for attempt in range(4):
        try:
            r = requests.post(f"{COLIBRI_URL}/v1/chat/completions", json=body, timeout=TIMEOUT)
            if (r.status_code >= 500 or r.status_code == 429) and attempt < 3:
                last = RuntimeError(f"Colibrì {r.status_code}: {r.text[:160]}")
                time.sleep(5 * (attempt + 1))
                continue
            if r.status_code >= 400:
                raise RuntimeError(f"Colibrì {r.status_code}: {r.text[:240]}")
            msg = (r.json().get("choices") or [{}])[0].get("message") or {}
            return msg.get("content") or ""
        except (requests.ConnectionError, requests.Timeout) as exc:
            last = exc
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"Colibrì недоступний: {last}")


def image_message(text: str, png_b64: str) -> dict[str, Any]:
    """Повідомлення користувача з текстом і скриншотом (формат OpenAI)."""
    return {"role": "user", "content": [
        {"type": "text", "text": text},
        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{png_b64}"}},
    ]}
