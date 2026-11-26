"""
mobile-use (MadeAgents) поверх локального Ollama.

Окреме віртуальне середовище, щоб не чіпати міст (gradio/opencv/pandas):
    .venv-mobileuse\\Scripts\\python.exe mobile_agent.py --check
    .venv-mobileuse\\Scripts\\python.exe mobile_agent.py "Відкрий Налаштування" --steps 8

Налаштування (змінні середовища):
    OLLAMA_URL=http://127.0.0.1:11434/v1   OpenAI-сумісний ендпоінт Ollama
    MOBILEUSE_MODEL=<GELab-Zero-4B>         ВІЗУАЛЬНА модель (ollama list); за замовчуванням GELab (ui_agent.GELAB_MODEL)
    ANDROID_SERIAL=emulator-5554           який пристрій (adb devices)

GELab-Zero: якщо в назві моделі є "gelab" (напр. hf.co/bartowski/stepfun-ai_GELab-Zero-4B-preview-GGUF:Q4_K_M),
замість Qwen-агента mobile-use працює gelab_agent.py - рідний промпт і формат дій цієї моделі.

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

import mobile_use
from mobile_use import Environment, VLMWrapper
from mobile_use.logger import setup_logger

OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434/v1")
GELAB_MODEL = "hf.co/bartowski/stepfun-ai_GELab-Zero-4B-preview-GGUF:Q4_K_M"   # як ui_agent.GELAB_MODEL
MODEL = os.environ.get("MOBILEUSE_MODEL") or GELAB_MODEL
SERIAL = os.environ.get("ANDROID_SERIAL", "emulator-5554")


def make_vlm(max_tokens: int = 1024) -> VLMWrapper:
    # Ollama не перевіряє ключ, але openai-клієнт вимагає непорожній.
    return VLMWrapper(model_name=MODEL, api_key="ollama", base_url=OLLAMA_URL,
                      max_tokens=max_tokens, temperature=0.0)


def check() -> int:
    """Перевірити зв'язок з Ollama і що модель бачить картинки (пристрій не потрібен)."""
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
    print(f"Ollama: {OLLAMA_URL}  model: {MODEL}")
    r = make_vlm(max_tokens=16).predict(msgs)
    answer = (r.choices[0].message.content or "").strip()
    print("Відповідь моделі:", answer)
    return 0 if "red" in answer.lower() else 1


def run(goal: str, steps: int) -> int:
    setup_logger(name="mobile_use")
    logging.getLogger("mobile_use").info("goal=%r model=%s serial=%s", goal, MODEL, SERIAL)
    env = Environment(serial_no=SERIAL)
    if "gelab" in MODEL.lower():
        import gelab_agent
        return gelab_agent.run(env, goal, steps, MODEL)
    agent =mobile_use.Agent.from_params(dict(type="Qwen", env=env, vlm=make_vlm(), max_steps=steps))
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
    return 0 if str(ep.status).endswith("FINISHED") else 1


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")   # кирилиця в консолі Windows
    ap =argparse.ArgumentParser(description="mobile-use + Ollama")
    ap.add_argument("goal", nargs="?", help="завдання природною мовою")
    ap.add_argument("--steps", type=int, default=10, help="максимум кроків агента")
    ap.add_argument("--check", action="store_true", help="лише перевірити зв'язок з моделлю")
    a = ap.parse_args()
    if a.check:
        sys.exit(check())
    if not a.goal:
        ap.error("потрібне завдання або --check")
    sys.exit(run(a.goal, a.steps))
