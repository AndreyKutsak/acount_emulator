"""
mobile-use (MadeAgents) поверх Claude API (Haiku) або локального Colibrì.

Окреме віртуальне середовище, щоб не чіпати міст (gradio/opencv/pandas):
    .venv-mobileuse\\Scripts\\python.exe mobile_agent.py --check
    .venv-mobileuse\\Scripts\\python.exe mobile_agent.py "Відкрий Налаштування" --steps 8

Налаштування (змінні середовища):
    MOBILEUSE_MODEL                        ВІЗУАЛЬНА модель; порожньо - AGENT_MODEL з automation/.env
                                           (claude-... - Claude API, інше/порожньо - Colibrì, див. local_llm.py)
    ANTHROPIC_API_KEY                      ключ Claude API (automation/.env)
    COLIBRI_URL=http://127.0.0.1:8790      Colibrì
    ANDROID_SERIAL=emulator-5554           який пристрій (adb devices)

GELab-Zero: якщо модель має "gelab" у назві, замість Qwen-агента mobile-use
працює gelab_agent.py - рідний промпт і формат дій цієї моделі.

УВАГА: агент сам обирає дії на телефоні. Не запускайте його, поки міст виконує
сценарій на тому ж пристрої, і спершу пробуйте на тестовому акаунті/емуляторі.
"""
from __future__ import annotations

import argparse
import base64
import io
import logging
import os
import sys
import time
from types import SimpleNamespace

import mobile_use
from mobile_use import Environment, VLMWrapper
from mobile_use.logger import setup_logger

import local_llm

MODEL = local_llm.default_model("MOBILEUSE_MODEL")     # з .env (AGENT_MODEL); "" - модель Colibrì
SERIAL = os.environ.get("ANDROID_SERIAL", "emulator-5554")


class ColibriVLM(VLMWrapper):
    """VLMWrapper для Colibrì: ліміт через max_completion_tokens (на max_tokens рушій падає), без роздумів."""

    def predict(self, messages, stream: bool = False, **kwargs):
        kwargs.update(self.vlm_kwargs)
        for attempt in range(self.max_retry):
            try:
                return self.client.chat.completions.create(
                    model=self.model_name, messages=messages, temperature=self.temperature, stream=stream,
                    extra_body={"max_completion_tokens": self.max_tokens, "enable_thinking": False}, **kwargs)
            except Exception as err:  # noqa: BLE001 - як у VLMWrapper: повтор, потім помилка
                logging.getLogger(__name__).warning("Colibrì: %s", err)
                if attempt + 1 >= self.max_retry:
                    raise
                time.sleep(self.retry_waiting_seconds * (attempt + 1))


class ClaudeVLM(VLMWrapper):
    """VLMWrapper для Claude: запит через SDK anthropic (local_llm.claude_chat), відповідь - у формі
    OpenAI (choices[0].message.content), бо агенти mobile-use читають саме її."""

    def predict(self, messages, stream: bool = False, **kwargs):
        stop = kwargs.get("stop")
        text = local_llm.claude_chat(messages, self.model_name, self.max_tokens,
                                     stop=[stop] if isinstance(stop, str) else stop)
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=text))])


def make_vlm(max_tokens: int = 1024) -> VLMWrapper:
    if local_llm.is_deepseek(MODEL):
        raise RuntimeError("DeepSeek через розширення працює лише з текстом, а цьому режиму потрібні "
                           "скриншоти: оберіть режим агента по розмітці екрана або Claude/Colibrì")
    if local_llm.is_claude(MODEL):
        # openai-клієнт усередині VLMWrapper не використовується, але вимагає ключ і адресу
        return ClaudeVLM(model_name=MODEL, api_key="unused", base_url="http://127.0.0.1:9/v1",
                         max_tokens=max_tokens)
    # Colibrì не перевіряє ключ, але openai-клієнт вимагає непорожній.
    vlm = ColibriVLM(model_name=local_llm.colibri_model(MODEL or None), api_key="colibri",
                     base_url=f"{local_llm.COLIBRI_URL}/v1", max_tokens=max_tokens, temperature=0.0,
                     retry_waiting_seconds=5)
    vlm.client = vlm.client.with_options(timeout=local_llm.TIMEOUT)
    return vlm


def check() -> int:
    """Перевірити зв'язок з моделлю і що вона бачить картинки (пристрій не потрібен)."""
    from PIL import Image, ImageDraw

    img = Image.new("RGB", (320, 120), "white")
    ImageDraw.Draw(img).rectangle([20, 20, 300, 100], fill=(220, 30, 30))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode()
    msgs = [{"role": "user", "content": [
        {"type": "text", "text": "What color is the large rectangle? Answer with one word."},
        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
    ]}]
    vlm = make_vlm(max_tokens=16)
    print(f"{local_llm.describe(MODEL)[1]}  model: {vlm.model_name}")
    try:
        r = vlm.predict(msgs)
    except RuntimeError as exc:
        print("Помилка:", exc)
        return 1
    answer = (r.choices[0].message.content or "").strip()
    print("Відповідь моделі:", answer)
    if local_llm.usage_line():
        print(local_llm.usage_line())
    return 0 if "red" in answer.lower() else 1


def run(goal: str, steps: int) -> int:
    setup_logger(name="mobile_use")
    try:
        vlm = make_vlm()
    except RuntimeError as exc:                       # Colibrì не запущений
        print(f"Підсумок: статус=FAILED кроків=0 повідомлення={exc}", flush=True)
        return 1
    logging.getLogger("mobile_use").info("goal=%r model=%s serial=%s", goal, vlm.model_name, SERIAL)
    env = Environment(serial_no=SERIAL)
    if "gelab" in vlm.model_name.lower():
        import gelab_agent
        rc = gelab_agent.run(env, goal, steps, vlm.model_name)
        if local_llm.usage_line():
            print(local_llm.usage_line(), flush=True)
        return rc
    agent =mobile_use.Agent.from_params(dict(type="Qwen", env=env, vlm=vlm, max_steps=steps))
    # agent.run() у mobile-use 0.3.0 зламаний (передає iter_run невідомий stream=False),
    # тому ітеруємо iter_run самі й друкуємо кожен крок для журналу панелі.
    seen = set()
    for sd in agent.iter_run(goal):
        if sd is None or sd.step_idx in seen:      # iter_run віддає крок двічі
            continue
        seen.add(sd.step_idx)
        print(f"[крок {sd.step_idx}] дія={sd.action} | думка={(sd.thought or '')[:200]!r}", flush=True)
    ep = agent.episode_data
    print(f"Підсумок: статус={ep.status} кроків={ep.num_steps} повідомлення={ep.message}", flush=True)
    if local_llm.usage_line():
        print(local_llm.usage_line(), flush=True)
    return 0 if str(ep.status).endswith("FINISHED") else 1


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")   # кирилиця в консолі Windows
    ap =argparse.ArgumentParser(description="mobile-use + Claude або Colibrì")
    ap.add_argument("goal", nargs="?", help="завдання природною мовою")
    ap.add_argument("--steps", type=int, default=10, help="максимум кроків агента")
    ap.add_argument("--check", action="store_true", help="лише перевірити зв'язок з моделлю")
    a = ap.parse_args()
    if a.check:
        sys.exit(check())
    if not a.goal:
        ap.error("потрібне завдання або --check")
    sys.exit(run(a.goal, a.steps))
