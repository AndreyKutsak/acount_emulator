"""Запуск: .venv\\Scripts\\python.exe -m unittest test_workflow -v"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import humanize
import workflow

XML = """<hierarchy>
 <node class="android.widget.FrameLayout" bounds="[0,0][1080,2000]">
  <node class="android.widget.EditText" resource-id="login_field" text="" focused="true" bounds="[100,300][900,400]"/>
  <node class="android.widget.Button" resource-id="com.app:id/btn_ok" text="OK" bounds="[100,500][500,600]"/>
  <node class="android.widget.TextView" text="Welcome back" bounds="[0,700][1080,800]"/>
 </node>
</hierarchy>"""


class FakeDevice:
    serial = "fake"

    def __init__(self, xml=XML):
        self.xml, self.calls = xml, []

    def dump_hierarchy(self):
        return self.xml

    def click(self, x, y):
        self.calls.append(("click", x, y))

    def send_keys(self, text, clear=True):
        self.calls.append(("type", text, clear))

    def press(self, key):
        self.calls.append(("press", key))


class HumanizeTest(unittest.TestCase):
    def test_point_always_inside_bounds_and_varies(self):
        pts = {humanize.point_in("[100,500][500,600]") for _ in range(300)}
        self.assertGreater(len(pts), 20)
        for x, y in pts:
            self.assertTrue(100 <= x <= 500 and 500 <= y <= 600)
            self.assertTrue(100 + 400 * 0.15 - 1 <= x <= 500 - 400 * 0.15 + 1)

    def test_tiny_element_and_disabled_jitter_use_center(self):
        self.assertEqual(humanize.point_in((0, 0, 4, 4)), (2, 2))
        with mock.patch.dict(os.environ, {"HUMAN_JITTER": "0"}):
            self.assertEqual(humanize.point_in((0, 0, 200, 100)), (100, 50))

    def test_pause_range_default_is_half_to_three_seconds(self):
        slept = []
        with mock.patch("humanize.time.sleep", slept.append):
            for _ in range(200):
                humanize.pause()
        self.assertTrue(all(0.5 <= t <= 3.0 for t in slept))
        self.assertGreater(max(slept) - min(slept), 1.0)


class WorkflowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        p = mock.patch.object(workflow, "DIR", Path(self.tmp.name))
        p.start()
        self.addCleanup(p.stop)
        s = mock.patch("humanize.time.sleep", lambda t: None)
        s.start()
        self.addCleanup(s.stop)

    def test_render_substitutes_and_reports_missing(self):
        self.assertEqual(workflow.render({"t": ["a {{x}}", 1]}, {"x": "b"}), {"t": ["a b", 1]})
        with self.assertRaises(workflow.MissingVar):
            workflow.render("{{nope}}", {})

    def test_record_tap_resolves_element_and_type_uses_focused_field(self):
        d = FakeDevice()
        workflow.record_start("t1", "fake")
        workflow.record(d, "fake", "tap", x=300, y=550)
        workflow.record(d, "fake", "type", text="hello", clear=True)
        wf = workflow.record_stop("fake")
        tap, typ = wf["steps"]
        self.assertEqual(tap["bounds"], [100, 500, 500, 600])
        self.assertEqual(tap["selector"], {"resource_id": "btn_ok"})
        self.assertEqual(typ["selector"], {"resource_id": "login_field"})
        self.assertEqual(workflow.load_workflow("t1")["steps"][0]["action"], "tap")

    def test_play_taps_inside_element_fills_vars_and_pauses_between_steps(self):
        d = FakeDevice()
        pauses = []
        with mock.patch("workflow.humanize.pause", lambda *a: pauses.append(a)):
            r = workflow.play(d, {"steps": [
                {"action": "type", "selector": {"resource_id": "login_field"}, "text": "{{login}}"},
                {"action": "tap", "selector": {"resource_id": "btn_ok"}},
                {"action": "tap", "x": 800, "y": 1000},
            ]}, {"login": "anna"})
        self.assertTrue(r["ok"], r)
        self.assertEqual(len(pauses), 2 + 1)    # між 3 кроками (2) + пауза після фокусу у type (1)
        clicks = [c for c in d.calls if c[0] == "click"]
        self.assertTrue(100 <= clicks[0][1] <= 900 and 300 <= clicks[0][2] <= 400)   # поле
        self.assertTrue(100 <= clicks[1][1] <= 500 and 500 <= clicks[1][2] <= 600)   # кнопка
        self.assertTrue(788 <= clicks[2][1] <= 812 and 988 <= clicks[2][2] <= 1012)  # «голі» x,y
        self.assertIn(("type", "anna", True), d.calls)

    def test_play_stops_on_failed_step(self):
        d = FakeDevice()
        with mock.patch.object(workflow, "_wait_node", lambda *a, **k: None):
            r = workflow.play(d, {"steps": [{"action": "tap", "selector": {"text": "Нема"}},
                                            {"action": "press", "key": "back"}]})
        self.assertFalse(r["ok"])
        self.assertEqual(len(r["steps"]), 1)
        self.assertNotIn(("press", "back"), d.calls)

    def test_rule_fires_when_element_appears_and_calls_backend(self):
        d = FakeDevice()
        sent = []
        with mock.patch.object(workflow, "_backend", lambda m, p, b=None: sent.append((m, p, b)) or {}):
            r = workflow.play(d, {"steps": [], "rules": [{
                "when": {"text_contains": "welcome"}, "once": True,
                "then": [{"action": "set_status", "account_id": "{{id}}", "status": "authorized"},
                         {"action": "add_account", "username": "{{u}}", "password": "{{p}}", "platform": "threads"}],
            }]}, {"id": "A1", "u": "anna", "p": "pw"}, watch_seconds=5)
        self.assertTrue(r["ok"], r)
        self.assertEqual(sent[0], ("PATCH", "/api/social-accounts/A1/auth-status",
                                   {"authStatus": "authorized", "authError": ""}))
        self.assertEqual(sent[1][0:2], ("POST", "/api/social-accounts"))
        self.assertEqual(sent[1][2]["username"], "anna")

    def test_rule_does_not_fire_when_element_absent(self):
        d = FakeDevice()
        t = iter([0, 0, 0.5, 1.0, 100, 100, 100])
        with mock.patch("workflow.time.time", lambda: next(t)), mock.patch("workflow.time.sleep", lambda s: None):
            ev = workflow.watch(d, [{"when": {"text": "Нема такого"}, "then": [{"action": "press", "key": "back"}]}],
                                {}, seconds=5)
        self.assertEqual(ev, [])
        self.assertEqual(d.calls, [])

    def test_validate_rejects_bad_action_and_ruleless_when(self):
        with self.assertRaises(ValueError):
            workflow.validate({"steps": [{"action": "explode"}]})
        with self.assertRaises(ValueError):
            workflow.validate({"rules": [{"when": {}, "then": []}]})

    def test_name_is_sanitised(self):
        with self.assertRaises(ValueError):
            workflow.save_workflow("../evil", {"steps": []})


if __name__ == "__main__":
    unittest.main()
