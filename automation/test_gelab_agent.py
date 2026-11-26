"""Запуск: .venv-mobileuse\\Scripts\\python.exe -m unittest test_gelab_agent -v"""
from __future__ import annotations

import unittest
from types import SimpleNamespace

from PIL import Image

import gelab_agent as g


def reply(action: str, explain: str = "e", summary: str = "s") -> str:
    return f"<THINK> думка </THINK>\nexplain:{explain}\taction:{action}\tsummary:{summary}"


class FakeDevice:
    def __init__(self) -> None:
        self.shells: list = []

    def shell(self, cmd):
        self.shells.append(cmd)
        if isinstance(cmd, str) and cmd.startswith("pm list packages"):
            return "package:com.instagram.barcelona\npackage:org.telegram.messenger\n"
        return ""


class FakeEnv:
    window_size = (720, 1600)
    wait_after_action_seconds = 0

    def __init__(self) -> None:
        self.actions: list = []
        self._d = FakeDevice()

    def get_state(self):
        return SimpleNamespace(pixels=Image.new("RGB", (72, 160), "white"), package="app")

    def execute_action(self, action):
        self.actions.append((action.name, action.parameters))


class ParseTest(unittest.TestCase):
    def test_click(self):
        a = g.parse_action(reply("CLICK\tpoint:500,597"))
        self.assertEqual(a["action"], "CLICK")
        self.assertEqual(a["point"], [500, 597])
        self.assertEqual(a["cot"], "думка")
        self.assertEqual(a["summary"], "s")

    def test_think_typos_and_case(self):
        a = g.parse_action("<think>x</THIN>\naction:click\tpoint:1 2")
        self.assertEqual(a["action"], "CLICK")
        self.assertEqual(a["point"], [1, 2])

    def test_slide_and_type(self):
        a = g.parse_action(reply("SLIDE\tpoint1:500,800\tpoint2:500,200"))
        self.assertEqual((a["point1"], a["point2"]), ([500, 800], [500, 200]))
        t = g.parse_action(reply("TYPE\tvalue:Привіт: світ\tpoint:300,100"))
        self.assertEqual(t["value"], "Привіт: світ")       # двокрапка в тексті не ламає розбір

    def test_bad(self):
        with self.assertRaises(ValueError):
            g.parse_action("просто текст")
        with self.assertRaises(ValueError):
            g.parse_action(reply("CLICK\tpoint:abc"))
        with self.assertRaises(ValueError):
            g.validate(g.parse_action(reply("FLY")))
        with self.assertRaises(ValueError):
            g.validate(g.parse_action(reply("CLICK")))

    def test_px(self):
        self.assertEqual(g.px([500, 597], 720, 1600), (360, 955))
        self.assertEqual(g.px([1000, 1000], 720, 1600), (719, 1599))
        self.assertEqual(g.px([-5, 2000], 720, 1600), (0, 1599))

    def test_prompt(self):
        p = g.build_prompt("Open Battery")
        self.assertIn("Open Battery指令结束", p)
        self.assertIn("暂无历史操作", p)
        self.assertIn("action:CLICK\\tpoint:x,y", p.replace("\t", "\\t"))
        self.assertIn("上一步", g.build_prompt("x", "上一步"))


class RunTest(unittest.TestCase):
    def run_with(self, replies: list[str], steps: int = 10):
        env, log, seen = FakeEnv(), [], []

        def llm(model, prompt, img):
            seen.append(prompt)
            return replies.pop(0)

        rc = g.run(env, "goal", steps, "gelab", llm=llm, out=log.append)
        return rc, env, log, seen

    def test_click_then_complete(self):
        rc, env, log, seen = self.run_with([reply("CLICK\tpoint:500,597", summary="натиснув Battery"),
                                            "<THINK>ok</THINK>\nexplain:e\taction:COMPLETE\treturn:готово"])
        self.assertEqual(rc, 0)
        self.assertEqual(env.actions, [("click", {"coordinate": [360, 955]})])
        self.assertIn("натиснув Battery", seen[1])          # summary переходить у наступний промпт
        self.assertIn("FINISHED", log[-1])
        self.assertIn("готово", log[-1])

    def test_type_ascii_and_cyrillic(self):
        rc, env, _, _ = self.run_with([reply("TYPE\tvalue:hello world\tpoint:500,100"),
                                       reply("TYPE\tvalue:Привіт"),
                                       reply("COMPLETE\treturn:ok")])
        self.assertEqual(rc, 0)
        self.assertIn(["input", "text", "hello%sworld"], env._d.shells)
        self.assertEqual(env.actions[0], ("click", {"coordinate": [360, 160]}))
        self.assertEqual(env.actions[-1], ("type", {"text": "Привіт"}))

    def test_awake_finds_package(self):
        _, env, _, _ = self.run_with([reply("AWAKE\tvalue:Telegram"), reply("COMPLETE\treturn:ok")])
        self.assertEqual(env.actions[0], ("open", {"text": "org.telegram.messenger"}))

    def test_stuck(self):
        rc, env, log, _ = self.run_with([reply("CLICK\tpoint:1,1")] * 5)
        self.assertEqual(rc, 1)
        self.assertEqual(len(env.actions), 2)               # третій однаковий клік уже не виконується
        self.assertIn("застряг", log[-1])

    def test_info_stops(self):
        rc, _, log, _ = self.run_with([reply("INFO\tvalue:Який пароль?")])
        self.assertEqual(rc, 1)
        self.assertIn("Який пароль?", log[-1])

    def test_bad_format_retries_then_max_steps(self):
        rc, env, log, _ = self.run_with(["сміття", reply("SLIDE\tpoint1:500,800\tpoint2:500,200")], steps=2)
        self.assertEqual(rc, 1)
        self.assertEqual(env.actions, [("swipe", {"coordinate": [360, 1280], "coordinate2": [360, 320]})])
        self.assertIn("помилка моделі", log[0])
        self.assertIn("MAX_STEPS", log[-1])


if __name__ == "__main__":
    unittest.main()
