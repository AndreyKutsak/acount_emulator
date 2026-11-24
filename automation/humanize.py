"""
«Людська» поведінка для кроків автоматизації: випадкова пауза між діями та
випадкова точка кліку всередині елемента (а не завжди в його центрі).

Налаштування (змінні середовища, за замовчуванням — як просив користувач):
    HUMAN_DELAY_MIN=0.5     секунд, нижня межа паузи між діями
    HUMAN_DELAY_MAX=3.0     секунд, верхня межа
    HUMAN_JITTER=1          0 — вимкнути відхилення, тапати рівно в центр
    HUMAN_JITTER_MARGIN=0.15 частка від ширини/висоти, яку не чіпаємо біля країв
"""
from __future__ import annotations

import os
import random
import re
import time
from typing import Optional

Bounds = tuple[int, int, int, int]


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except ValueError:
        return default


def delay_range() -> tuple[float, float]:
    lo = max(0.0, _env_float("HUMAN_DELAY_MIN", 0.5))
    hi = max(lo, _env_float("HUMAN_DELAY_MAX", 3.0))
    return lo, hi


def pause(lo: Optional[float] = None, hi: Optional[float] = None) -> float:
    """Поспати випадковий час між діями (за замовчуванням 0.5–3 с). Повертає скільки."""
    dlo, dhi = delay_range()
    lo = dlo if lo is None else lo
    hi = dhi if hi is None else max(lo, hi)
    t = random.uniform(lo, hi)
    time.sleep(t)
    return t


def parse_bounds(bounds: str | Bounds | list) -> Bounds:
    """'[x1,y1][x2,y2]' (формат uiautomator) або (x1,y1,x2,y2) -> кортеж із 4 чисел."""
    if isinstance(bounds, str):
        nums = [int(n) for n in re.findall(r"-?\d+", bounds)[:4]]
    else:
        nums = [int(n) for n in bounds[:4]]
    if len(nums) != 4:
        raise ValueError(f"некоректні bounds: {bounds!r}")
    x1, y1, x2, y2 = nums
    return min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)


def center(bounds: str | Bounds | list) -> tuple[int, int]:
    x1, y1, x2, y2 = parse_bounds(bounds)
    return (x1 + x2) // 2, (y1 + y2) // 2


def jitter_enabled() -> bool:
    return os.environ.get("HUMAN_JITTER", "1").lower() not in ("0", "false", "no", "off")


def point_in(bounds: str | Bounds | list, margin: Optional[float] = None) -> tuple[int, int]:
    """Випадкова точка ВСЕРЕДИНІ елемента.

    Не ближче `margin` (частка розміру) до краю, щоб не потрапити на межу, і
    з розподілом до центру (трикутний) — люди влучають ближче до середини.
    Для крихітних елементів (<6 px) або з вимкненим HUMAN_JITTER — центр.
    """
    x1, y1, x2, y2 = parse_bounds(bounds)
    w, h = x2 - x1, y2 - y1
    if not jitter_enabled() or w < 6 or h < 6:
        return (x1 + x2) // 2, (y1 + y2) // 2
    m = _env_float("HUMAN_JITTER_MARGIN", 0.15) if margin is None else margin
    m = min(max(m, 0.0), 0.45)
    ax, bx = x1 + w * m, x2 - w * m
    ay, by = y1 + h * m, y2 - h * m
    x = random.triangular(ax, bx, (ax + bx) / 2)
    y = random.triangular(ay, by, (ay + by) / 2)
    return int(round(x)), int(round(y))


def tap(d, bounds: str | Bounds | list, *, delay: bool = True) -> tuple[int, int]:
    """Тап у випадкову точку в межах елемента, перед ним — випадкова пауза."""
    if delay:
        pause()
    x, y = point_in(bounds)
    d.click(x, y)
    return x, y
