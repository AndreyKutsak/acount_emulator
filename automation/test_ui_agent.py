"""Запуск: .venv\\Scripts\\python.exe -m unittest test_ui_agent -v"""
import json
import unittest
from unittest import mock

import ui_agent

HOME = """<hierarchy>
 <node package="com.android.systemui" class="android.widget.TextView" text="12:10" clickable="false" bounds="[0,0][100,48]"/>
 <node package="launcher" class="android.widget.FrameLayout" clickable="false" bounds="[0,48][720,1500]">
  <node package="launcher" class="android.widget.TextView" text="Settings" content-desc="Settings" clickable="true" bounds="[100,1200][250,1340]"/>
  <node package="launcher" class="android.view.ViewGroup" clickable="true" bounds="[300,1200][450,1340]">
   <node package="launcher" class="android.widget.TextView" text="Chrome" clickable="false" bounds="[310,1300][440,1330]"/>
  </node>
  <node package="launcher" class="android.widget.EditText" resource-id="com.x:id/search" text="" clickable="true" bounds="[32,1391][688,1480]"/>
  <node package="launcher" class="android.widget.ImageView" clickable="false" bounds="[0,0][0,0]" content-desc="hidden"/>
 </node>
</hierarchy>"""

NET = HOME.replace('text="Settings" content-desc="Settings"', 'text="Network &amp; internet" content-desc=""')


class FakeDevice:
    def __init__(self, screens):
        self.screens, self.calls = list(screens), []

    def dump_hierarchy(self):
        return self.screens[0]

    def app_current(self):
        return {"package": "launcher"}

    def shell(self, cmd, timeout=10):
        return mock.Mock(output="com.android.settings/.Settings\ncom.android.chrome/x.Main\n")

    def click(self, x, y):
        self.calls.append(("click", x, y))
        if len(self.screens) > 1:
            self.screens.pop(0)

    def send_keys(self, text, clear=True):
        self.calls.append(("type", text))

    def press(self, key):
        self.calls.append(("press", key))

    def swipe_ext(self, direction, scale=0.6):
        self.calls.append(("swipe", direction))

    def app_start(self, pkg, wait=True):
        self.calls.append(("app_start", pkg))


def reply(**kw):
    return json.dumps({"thought": "t", **kw})


class CompactTest(unittest.TestCase):
    def test_keeps_labeled_and_interactive_skips_systemui_hidden_and_child_duplicates(self):
        items = ui_agent.compact(HOME)
        labels = [it["label"] for it in items]
        self.assertNotIn("12:10", labels)            # статус-бар
        self.assertNotIn("hidden", labels)           # нульовий розмір
        self.assertIn("Settings", labels)
        self.assertIn("Chrome", labels)              # підпис батька з дитини
        self.assertEqual(labels.count("Chrome"), 1)  # дитина не дублюється
        edit = next(it for it in items if "edit" in it["flags"])
        self.assertEqual(edit["id"], "search")
        self.assertEqual([it["i"] for it in items], list(range(len(items))))

    def test_render_has_index_label_flags_and_center(self):
        txt = ui_agent.render(ui_agent.compact(HOME))
        self.assertIn('[0] TextView "Settings" (tap) @175,1270', txt)
        self.assertEqual(ui_agent.render([]), "(no elements visible in the UI tree)")


def form_xml(user="", pwd="", pwd_chars=0):
    """Екран входу: два поля (з hint) і кнопка «Log in»."""
    return f"""<hierarchy><node package="app" class="android.widget.FrameLayout" bounds="[0,0][720,1500]">
  <node package="app" class="android.widget.EditText" resource-id="x:id/user" text="{user or 'Username'}" hint="Username" clickable="true" password="false" bounds="[40,300][680,400]"/>
  <node package="app" class="android.widget.EditText" resource-id="x:id/pass" text="{'•' * pwd_chars or 'Password'}" hint="Password" clickable="true" password="true" bounds="[40,450][680,550]"/>
  <node package="app" class="android.widget.Button" text="Log in" clickable="true" bounds="[40,700][680,800]"/>
</node></hierarchy>"""


class FieldsTest(unittest.TestCase):
    def test_empty_vs_filled_and_hidden_password(self):
        empty = ui_agent.compact(form_xml())
        self.assertEqual([ui_agent.field_state(i) for i in empty if i["field"]], ["EMPTY", "EMPTY"])
        self.assertEqual([i["label"] for i in empty if i["field"]], ["Username", "Password"])
        only_user = [ui_agent.field_state(i) for i in ui_agent.compact(form_xml("alex")) if i["field"]]
        self.assertEqual(only_user, ['FILLED("alex")', "EMPTY"])
        both = ui_agent.compact(form_xml("alex", "", 8))
        self.assertEqual([ui_agent.field_state(i) for i in both if i["field"]],
                         ['FILLED("alex")', "FILLED(hidden, 8 chars)"])
        self.assertNotIn("•", ui_agent.render(both))            # значення пароля в промпт не потрапляє

    def test_summary_counts_empty_and_all_filled(self):
        self.assertIn("Still EMPTY: 2", ui_agent.fields_summary(ui_agent.compact(form_xml())))
        txt = ui_agent.fields_summary(ui_agent.compact(form_xml("alex", "x", 5)))
        self.assertIn("Password: FILLED(hidden, 5 chars)", txt)
        self.assertEqual(ui_agent.fields_summary(ui_agent.compact(HOME.replace("EditText", "TextView"))), "")

    def test_guard_blocks_submit_while_empty_and_allows_when_filled(self):
        items = ui_agent.compact(form_xml("alex"))
        login = next(i["i"] for i in items if i["label"] == "Log in")
        msg = ui_agent.guard_block({"action": "tap", "index": login}, items)
        self.assertIn("BLOCKED", msg)
        self.assertIn("Password", msg)
        done = ui_agent.compact(form_xml("alex", "", 6).replace('text="Password"', 'text="••••••"'))
        login = next(i["i"] for i in done if i["label"] == "Log in")
        self.assertIsNone(ui_agent.guard_block({"action": "tap", "index": login}, done))
        field = next(i["i"] for i in items if i["field"])
        self.assertIsNone(ui_agent.guard_block({"action": "tap", "index": field}, items))

    def test_verify_typed_ok_mismatch_and_empty(self):
        before = ui_agent.compact(form_xml())
        user = next(i for i in before if i["field"])
        ok, _ = ui_agent.verify_typed(ui_agent.compact(form_xml("alex")), user, "alex")
        self.assertTrue(ok)
        ok, msg = ui_agent.verify_typed(ui_agent.compact(form_xml("alexx")), user, "bob")
        self.assertFalse(ok)
        self.assertIn("instead of", msg)
        ok, msg = ui_agent.verify_typed(ui_agent.compact(form_xml()), user, "alex")
        self.assertFalse(ok)
        self.assertIn("EMPTY", msg)


def field(label, pwd=False, text=""):
    return {"label": label, "id": "", "bounds": (0, 0, 10, 10), "i": 0,
            "field": {"filled": bool(text), "value": text, "chars": len(text), "password": pwd}}


class MatchTest(unittest.TestCase):
    DATA = {"first_name": "Alex", "last_name": "Morgan", "email": "a@b.c", "phone": "5550100",
            "username": "alex.m", "password": "Secret1!", "birth_date": "15.06.1998", "city": "Kyiv"}

    def test_placeholders_map_to_data_keys(self):
        cases = {"First name": "Alex", "Last name": "Morgan", "Surname": "Morgan", "Email": "a@b.c",
                 "E-mail address": "a@b.c", "Phone": "5550100", "Mobile number": "5550100",
                 "Username": "alex.m", "Date of birth": "15.06.1998", "Ім'я": "Alex", "Прізвище": "Morgan",
                 "Пароль": "Secret1!", "Електронна пошта": "a@b.c", "City": "Kyiv"}
        for hint, want in cases.items():
            hit = ui_agent.match_field(field(hint), self.DATA)
            self.assertIsNotNone(hit, hint)
            self.assertEqual(hit[1], want, hint)

    def test_password_by_flag_combined_login_and_unknown(self):
        self.assertEqual(ui_agent.match_field(field("Anything", pwd=True), self.DATA)[1], "Secret1!")
        self.assertEqual(ui_agent.match_field(field("Phone number, username or email"), self.DATA)[1], "alex.m")
        self.assertEqual(ui_agent.match_field(field("Phone number, username or email"),
                                              {"email": "a@b.c"})[1], "a@b.c")
        self.assertIsNone(ui_agent.match_field(field("Bio"), self.DATA))
        self.assertIsNone(ui_agent.match_field(field("Password"), {"email": "a@b.c"}))   # даних немає

    def test_signup_combined_field_prefers_email_over_username(self):
        # форма реєстрації: «Mobile number or email» без слова username - вписуємо пошту, а не логін
        self.assertEqual(ui_agent.match_field(field("Mobile number or email"), self.DATA)[1], "a@b.c")
        self.assertEqual(ui_agent.match_field(field("Phone number or email address"), self.DATA)[1], "a@b.c")
        self.assertEqual(ui_agent.match_field(field("Mobile number or email"), {"username": "alex.m"})[1], "alex.m")

    def test_confirmation_code_field(self):
        for hint in ("Confirmation code", "Enter the 6-digit code", "Security code", "Код підтвердження", "Введіть код"):
            hit = ui_agent.match_field(field(hint), {"code": "482913"})
            self.assertEqual(hit, ("code", "482913"), hint)
        self.assertIsNone(ui_agent.match_field(field("Confirmation code"), {"email": "a@b.c"}))

    def test_full_name_falls_back_to_first_plus_last(self):
        self.assertEqual(ui_agent.match_field(field("Full name"), self.DATA)[1], "Alex Morgan")

    def test_pick_autofill_skips_filled_and_exhausted_attempts(self):
        a, b = field("Username"), field("Email", text="old@x.y")
        a["i"], b["i"] = 0, 1
        self.assertEqual(ui_agent.pick_autofill([a, b], self.DATA, {})[0], 0)      # email вже заповнено: не чіпаємо
        self.assertIsNone(ui_agent.pick_autofill([a, b], self.DATA, {"Username": 2}))


class RunAutofillTest(unittest.TestCase):
    def setUp(self):
        for target in ("ui_agent.humanize.time.sleep", "ui_agent.time.sleep"):
            p = mock.patch(target, lambda s: None)
            p.start()
            self.addCleanup(p.stop)

    def test_autofill_fills_by_placeholder_without_calling_model_and_hides_password(self):
        screens = [form_xml(), form_xml("alex"), form_xml("alex", "", 8).replace("•" * 8, "•" * 8)]

        class Dev(FakeDevice):
            def send_keys(self, text, clear=True):
                self.calls.append(("type", text))
                if len(self.screens) > 1:
                    self.screens.pop(0)

            def click(self, x, y):
                self.calls.append(("click", x, y))             # тап екран не міняє, лише введення

        dev = Dev(screens)
        asked = []
        answers = iter([reply(action="done", text="ok")])

        def llm(msgs):
            asked.append(msgs[1]["content"])
            return next(answers)

        lines = []
        res = ui_agent.run(dev, "log in", 6, llm=llm, out=lines.append,
                           data={"username": "alex", "password": "Secret!1"})
        text = "\n".join(lines)
        self.assertEqual([c for c in dev.calls if c[0] == "type"], [("type", "alex"), ("type", "Secret!1")])
        self.assertEqual(len(asked), 1)                                   # модель лише сказала done
        self.assertNotIn("Secret!1", text + "".join(asked))               # пароль не в журналі й не в промпті
        self.assertIn("text='***'", text)
        self.assertIn("autofill", text)
        self.assertEqual(res["status"], "FINISHED")


class RunFormTest(unittest.TestCase):
    def setUp(self):
        fp = mock.patch.object(ui_agent, "FREE_TEXT", True)
        fp.start()
        self.addCleanup(fp.stop)
        for target in ("ui_agent.humanize.time.sleep", "ui_agent.time.sleep"):
            p = mock.patch(target, lambda s: None)
            p.start()
            self.addCleanup(p.stop)

    def test_done_is_blocked_after_failed_verification_then_run_fails_with_report(self):
        class Dev(FakeDevice):
            def send_keys(self, text, clear=True):         # ввід «губиться»: поле лишається порожнім
                self.calls.append(("type", text))

        dev = Dev([form_xml()])
        answers = iter([reply(action="type", index=0, text="alex"), reply(action="done", text="ok"),
                        reply(action="done", text="ok"), reply(action="done", text="ok")])
        lines = []
        res = ui_agent.run(dev, "g", 6, llm=lambda m: next(answers), out=lines.append)
        text = "\n".join(lines)
        self.assertIn("перевірка поля", text)
        self.assertIn("BLOCKED done", text)
        self.assertIn("Поля: Username=EMPTY; Password=EMPTY", text)
        self.assertEqual(res["status"], "FAILED")
        self.assertIn("не пройшли перевірку", res["message"])

    def test_submit_blocked_with_empty_fields_then_filled_and_logs_in(self):
        screens = [form_xml(), form_xml("alex"), form_xml("alex", "", 6).replace('text="Password"', 'text="••••••"')]

        class Dev(FakeDevice):
            def send_keys(self, text, clear=True):
                self.calls.append(("type", text))
                if len(self.screens) > 1:
                    self.screens.pop(0)

        dev = Dev(screens)
        answers = iter([reply(action="tap", index=2),                       # Log in при порожніх полях
                        reply(action="type", index=0, text="alex"),
                        reply(action="type", index=1, text="secret"),
                        reply(action="done", text="ok")])
        lines = []
        res = ui_agent.run(dev, "g", 8, llm=lambda m: next(answers), out=lines.append)
        text = "\n".join(lines)
        self.assertIn("BLOCKED tap", text)
        self.assertNotIn(("click", 360, 750), dev.calls)       # «Log in» не натискали, поки поля порожні
        self.assertEqual(res["status"], "FINISHED")
        self.assertIn("Password=FILLED(hidden, 6 chars)", text)


class DecisionTest(unittest.TestCase):
    def test_valid_and_invalid_replies(self):
        self.assertEqual(ui_agent.parse_decision(reply(action="tap", index=1), 3)["index"], 1)
        self.assertEqual(ui_agent.parse_decision("note " + reply(action="back") + " end", 3)["action"], "back")
        for bad in (reply(action="tap", index=7), reply(action="fly"), reply(action="type", index=0),
                    reply(action="swipe"), reply(action="open_app"), "no json at all", ""):
            with self.assertRaises(ValueError, msg=bad):
                ui_agent.parse_decision(bad, 3)


class RunTest(unittest.TestCase):
    def setUp(self):
        fp = mock.patch.object(ui_agent, "FREE_TEXT", True)
        fp.start()
        self.addCleanup(fp.stop)
        for target in ("ui_agent.humanize.time.sleep", "ui_agent.time.sleep"):
            p = mock.patch(target, lambda s: None)
            p.start()
            self.addCleanup(p.stop)

    def test_taps_inside_element_and_finishes(self):
        dev = FakeDevice([HOME, NET])
        answers = iter([reply(action="tap", index=0), reply(action="done", text="ok")])
        res = ui_agent.run(dev, "open settings", 5, llm=lambda m: next(answers), out=lambda s: None)
        self.assertEqual(res["status"], "FINISHED")
        _, x, y = dev.calls[0]
        self.assertTrue(100 <= x <= 250 and 1200 <= y <= 1340)

    def test_prompt_contains_screen_apps_and_history(self):
        dev = FakeDevice([HOME, NET])
        seen = []
        answers = iter([reply(action="tap", index=0), reply(action="done", text="ok")])

        def llm(msgs):
            seen.append(msgs[1]["content"])
            return next(answers)

        ui_agent.run(dev, "open settings", 5, llm=llm, out=lambda s: None)
        self.assertIn("com.android.settings", seen[0])
        self.assertIn('"Settings"', seen[0])
        self.assertIn("screen changed", seen[1])
        self.assertIn("Network & internet", seen[1])

    def test_type_swipe_back_open_app(self):
        dev = FakeDevice([HOME])
        answers = iter([reply(action="type", index=2, text="привіт"), reply(action="swipe", direction="up"),
                        reply(action="back"), reply(action="open_app", package="com.android.settings"),
                        reply(action="done", text="ok")])
        ui_agent.run(dev, "g", 10, llm=lambda m: next(answers), out=lambda s: None)
        kinds = [c[0] for c in dev.calls]
        self.assertEqual(kinds, ["click", "type", "press", "swipe", "press", "app_start"])
        self.assertIn(("type", "привіт"), dev.calls)
        self.assertEqual(dev.calls[2], ("press", "enter"))                     # поле пошуку - пошук відправлено

    def test_three_invalid_replies_fail(self):
        res = ui_agent.run(FakeDevice([HOME]), "g", 10, llm=lambda m: "", out=lambda s: None)
        self.assertEqual(res["status"], "FAILED")

    def test_unchanged_screen_is_reported_and_steps_are_limited(self):
        dev = FakeDevice([HOME])
        seen = []

        def llm(msgs):
            seen.append(msgs[1]["content"])
            return reply(action="swipe", direction="left")

        res = ui_agent.run(dev, "g", 3, llm=llm, out=lambda s: None)
        self.assertEqual(res["status"], "MAX_STEPS")
        self.assertIn("try a different action", seen[-1])


if __name__ == "__main__":
    unittest.main()


class AllowedAppTest(unittest.TestCase):
    def setUp(self):
        for target in ("ui_agent.humanize.time.sleep", "ui_agent.time.sleep"):
            p = mock.patch(target, lambda s: None)
            p.start()
            self.addCleanup(p.stop)

    def _dev(self, pkg):
        class Dev(FakeDevice):
            def app_current(self):
                return {"package": self.pkg}

            def click(self, x, y):
                self.calls.append(("click", x, y))

            def app_start(self, p, wait=True):
                self.calls.append(("app_start", p))
                self.pkg = p
        d = Dev([form_xml()])
        d.pkg = pkg
        return d

    def test_opens_allowed_app_at_start_and_types_there(self):
        dev = self._dev("launcher")
        res = ui_agent.run(dev, "g", 4, llm=lambda m: reply(action="done", text="ok"), out=lambda s: None,
                           data={"username": "alex"}, allowed_apps=["com.target"])
        self.assertEqual(dev.calls[0], ("app_start", "com.target"))
        self.assertIn(("type", "alex"), dev.calls)

    def test_typing_blocked_when_app_changed_and_autofill_paused(self):
        dev = self._dev("com.target")
        seen = []
        answers = iter([reply(action="type", index=0, text="alex"), reply(action="done", text="ok")])

        def llm(msgs):
            seen.append(msgs[1]["content"])
            return next(answers)

        dev.pkg = "com.other"                      # агент у чужому застосунку, а дозволено com.target
        lines = []
        with mock.patch.object(ui_agent, "launchable_apps", lambda d: []):
            ui_agent.run(dev, "g", 3, llm=llm, out=lines.append, data={"username": "alex"},
                         allowed_apps=["com.target"])
        text = "\n".join(lines)
        self.assertEqual(dev.calls[0], ("app_start", "com.target"))     # спершу повернувся в дозволений
        self.assertNotIn("BLOCKED type", text)

    def test_blocked_type_in_wrong_app_and_hint_in_prompt(self):
        dev = self._dev("com.target")
        seen = []
        answers = iter([reply(action="type", index=0, text="alex"), reply(action="done", text="ok")])

        def llm(msgs):
            seen.append(msgs[1]["content"])
            dev.pkg = "com.other"                  # застосунок «вилетів» між кроками
            return next(answers)

        lines = []
        ui_agent.run(dev, "g", 3, llm=llm, out=lines.append, allowed_apps=["com.target"])
        text = "\n".join(lines)
        self.assertIn("BLOCKED type", text)
        self.assertNotIn(("type", "alex"), dev.calls)
        self.assertIn("ONLY in: com.target", seen[0])

    def test_first_typing_locks_the_app(self):
        dev = self._dev("com.first")
        answers = iter([reply(action="type", index=0, text="a"), reply(action="done", text="ok")])
        lines = []
        ui_agent.run(dev, "g", 3, llm=lambda m: next(answers), out=lines.append)
        self.assertIn("введення дозволено лише в com.first", "\n".join(lines))


class FormattingAndDuplicateTest(unittest.TestCase):
    def test_formatted_values_verify_ok(self):
        t = {"label": "Phone", "id": "", "bounds": (0, 0, 10, 10), "field": {}}
        cur = field("Phone", text="555-0100")
        cur["bounds"] = t["bounds"]
        ok, _ = ui_agent.verify_typed([cur], t, "5550100")
        self.assertTrue(ok)
        cur = field("Date", text="15 Jun 1998")
        cur["bounds"] = t["bounds"]
        self.assertTrue(ui_agent.verify_typed([cur], t, "15.06.1998")[0] is False)   # різний вміст - все ще помилка

    def test_same_value_not_typed_into_second_field(self):
        a = field("Phone", text="555-0100")
        b = field("Phone")
        a["i"], b["i"] = 0, 1
        b["bounds"] = (0, 20, 10, 30)
        self.assertIsNone(ui_agent.pick_autofill([a, b], {"phone": "5550100"}, {}))
        self.assertEqual(ui_agent.pick_autofill([a, b], {"phone": "5551234"}, {})[0], 1)   # інше значення - можна


class ScrollAndOverwriteTest(unittest.TestCase):
    def setUp(self):
        for target in ("ui_agent.humanize.time.sleep", "ui_agent.time.sleep"):
            p = mock.patch(target, lambda s: None)
            p.start()
            self.addCleanup(p.stop)

    @staticmethod
    def long_form(email_visible, name="", email=""):
        email_node = (f'<node package="app" class="android.widget.EditText" text="{email or "Email"}" hint="Email" '
                      f'clickable="true" bounds="[40,900][680,1000]"/>') if email_visible else ""
        return f"""<hierarchy><node package="app" class="android.widget.ScrollView" scrollable="true" bounds="[0,0][720,1500]">
          <node package="app" class="android.widget.EditText" text="{name or 'First name'}" hint="First name" clickable="true" bounds="[40,300][680,400]"/>
          {email_node}</node></hierarchy>"""

    def test_autoscroll_reveals_field_then_autofills_it(self):
        screens = [self.long_form(False), self.long_form(False, "Alex"), self.long_form(True, "Alex"),
                   self.long_form(True, "Alex", "a@b.c")]

        class Dev(FakeDevice):
            def send_keys(self, text, clear=True):
                self.calls.append(("type", text))
                self.screens.pop(0)

            def swipe_ext(self, direction, scale=0.6):
                self.calls.append(("swipe", direction))
                self.screens.pop(0)

            def click(self, x, y):
                self.calls.append(("click", x, y))

        dev = Dev(screens)
        answers = iter([reply(action="done", text="ok")])
        lines = []
        res = ui_agent.run(dev, "g", 8, llm=lambda m: next(answers), out=lines.append,
                           data={"first_name": "Alex", "email": "a@b.c"})
        kinds = [c[0] for c in dev.calls]
        self.assertEqual([c for c in dev.calls if c[0] in ("type", "swipe")],
                         [("type", "Alex"), ("swipe", "up"), ("type", "a@b.c")])
        self.assertIn("autoscroll", "\n".join(lines))
        self.assertEqual(res["status"], "FINISHED")

    def test_model_cannot_overwrite_filled_field_but_may_fix_unverified_one(self):
        dev = FakeDevice([form_xml("alex")])
        answers = iter([reply(action="type", index=0, text="zzz"), reply(action="done", text="ok")])
        lines = []
        ui_agent.run(dev, "g", 3, llm=lambda m: next(answers), out=lines.append)
        self.assertIn("already FILLED", "\n".join(lines))
        self.assertNotIn(("type", "zzz"), dev.calls)


class InventedTextTest(unittest.TestCase):
    def test_authorized_text_rules(self):
        goal = "Type hello world into the search box"
        self.assertTrue(ui_agent.text_authorized("hello world", goal, {}))
        self.assertTrue(ui_agent.text_authorized("5550100", goal, {"phone": "555-0100"}))
        self.assertFalse(ui_agent.text_authorized("123-4567890", goal, {"phone": "5550100"}))
        with mock.patch.object(ui_agent, "FREE_TEXT", True):
            self.assertTrue(ui_agent.text_authorized("anything", goal, {}))

    def test_run_blocks_invented_text(self):
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            dev = FakeDevice([form_xml()])
            answers = iter([reply(action="type", index=0, text="made up value"), reply(action="done", text="ok")])
            lines = []
            ui_agent.run(dev, "Open the app and wait", 3, llm=lambda m: next(answers), out=lines.append)
        self.assertIn("do not invent", "\n".join(lines))
        self.assertNotIn(("type", "made up value"), dev.calls)


class ComposeTextTest(unittest.TestCase):
    POST = "Запусти Threads і напиши пост, який привертає увагу"

    def test_compose_detected_from_task(self):
        for goal in (self.POST, "Придумай коментар до поста", "Write a short post about work",
                     "створи пост про роботу"):
            self.assertTrue(ui_agent.compose_allowed(goal), goal)
        for goal in ("Вподобай 10 постів", "Open the app and wait", "Складний вхід"):
            self.assertFalse(ui_agent.compose_allowed(goal), goal)

    def test_composed_text_allowed_but_never_for_password(self):
        pwd = {"field": {"password": True, "filled": False}}
        txt = {"field": {"password": False, "filled": False}}
        self.assertTrue(ui_agent.text_authorized("Шукаю роботу 💼", self.POST, {}, txt))
        self.assertFalse(ui_agent.text_authorized("Шукаю роботу 💼", self.POST, {}, pwd))
        self.assertFalse(ui_agent.text_authorized("Шукаю роботу 💼", "Вподобай пости", {}, txt))
        with mock.patch.object(ui_agent, "FREE_TEXT", True):
            self.assertFalse(ui_agent.text_authorized("secret", "g", {}, pwd))

    def test_run_types_composed_post(self):
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            dev = FakeDevice([form_xml()])
            answers = iter([reply(action="type", index=0, text="Шукаю роботу 💼 Діліться вакансіями!"),
                            reply(action="done", text="ok")])
            lines = []
            ui_agent.run(dev, self.POST, 3, llm=lambda m: next(answers), out=lines.append)
        self.assertNotIn("BLOCKED type: this text is not in the task", "\n".join(lines))
        self.assertIn(("type", "Шукаю роботу 💼 Діліться вакансіями!"), dev.calls)

    def test_long_dashes_replaced_by_hyphen(self):
        self.assertEqual(ui_agent.clean_dashes("Шукаю роботу — онлайн–вакансії"), "Шукаю роботу - онлайн - вакансії")
        self.assertEqual(ui_agent.clean_dashes("без тире - все ок"), "без тире - все ок")

    def test_run_types_text_without_long_dash(self):
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            dev = FakeDevice([form_xml()])
            answers = iter([reply(action="type", index=0, text="Пост — про роботу"), reply(action="done", text="ok")])
            ui_agent.run(dev, self.POST, 3, llm=lambda m: next(answers), out=lambda l: None)
        self.assertIn(("type", "Пост - про роботу"), dev.calls)

    def test_prompt_tells_model_to_write(self):
        msgs = ui_agent.build_messages(self.POST, "app", [], [])
        self.assertIn("WRITE text", msgs[1]["content"])
        self.assertNotIn("WRITE text", ui_agent.build_messages("Вподобай пости", "app", [], [])[1]["content"])


def gallery_xml(selected=False):
    """Сітка галереї Threads: камера + 3 фото (найновіше першим), опційно перше вибране."""
    def tile(i, desc, y):
        return (f'<node package="app" class="android.view.ViewGroup" resource-id="x:id/gallery_picker_grid_item_container" '
                f'content-desc="{desc}" clickable="true" bounds="[{i * 200},{y}][{i * 200 + 190},{y + 190}]"/>')
    first = ("Вибрано 1 з 10, Ескіз світлини, Додано 5 с тому" if selected else "Ескіз світлини, Додано 5 с тому")
    return ('<hierarchy><node package="app" class="android.widget.FrameLayout" bounds="[0,0][720,1500]">'
            + tile(0, "Камера", 300) + tile(1, first, 300)
            + tile(2, "Ескіз світлини, Додано 9 хв тому", 300) + tile(0, "Ескіз світлини, Додано 2 год тому", 500)
            + '<node package="app" class="android.widget.Button" text="Готово" clickable="true" bounds="[500,1300][700,1400]"/>'
            + "</node></hierarchy>")


class GalleryGuardTest(unittest.TestCase):
    def test_any_tile_tap_is_redirected_to_newest_photo(self):
        items = ui_agent.compact(gallery_xml())
        camera = next(it["i"] for it in items if it["label"] == "Камера")
        newest = next(it["i"] for it in items if "5 с" in it["label"])
        old = next(it["i"] for it in items if "2 год" in it["label"])
        for idx in (camera, old, newest):
            self.assertEqual(ui_agent.gallery_redirect({"action": "tap", "index": idx}, items), ("pick", newest))
        self.assertEqual(ui_agent.gallery_redirect({"action": "long_press", "index": camera}, items), ("pick", newest))

    def test_after_selection_tiles_are_blocked_and_other_taps_pass(self):
        items = ui_agent.compact(gallery_xml(selected=True))
        tile = next(it["i"] for it in items if "9 хв" in it["label"])
        kind, msg = ui_agent.gallery_redirect({"action": "tap", "index": tile}, items)
        self.assertEqual(kind, "block")
        self.assertIn("Done", msg)
        done = next(it["i"] for it in items if it["label"] == "Готово")
        self.assertIsNone(ui_agent.gallery_redirect({"action": "tap", "index": done}, items))
        self.assertIsNone(ui_agent.gallery_redirect({"action": "back"}, items))

    def test_run_taps_chosen_photo_not_models_tile(self):
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            dev = FakeDevice([gallery_xml()])
            items = ui_agent.compact(gallery_xml())
            camera = next(it["i"] for it in items if it["label"] == "Камера")
            answers = iter([reply(action="tap", index=camera), reply(action="done", text="ok")])
            lines = []
            ui_agent.run(dev, "pick a photo", 3, llm=lambda m: next(answers), out=lines.append)
        text = "\n".join(lines)
        self.assertIn("фото обирає система", text)
        x, y = dev.calls[0][1], dev.calls[0][2]
        self.assertTrue(200 <= x <= 390 and 300 <= y <= 490, (x, y))     # плитка найновішого фото, не камера


class FinishAfterFillTest(unittest.TestCase):
    def test_finishes_without_asking_model_when_all_data_entered(self):
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            screens = [form_xml(), form_xml("alex"), form_xml("alex", "", 6).replace('text="Password"', 'text="••••••"')]

            class Dev(FakeDevice):
                def send_keys(self, text, clear=True):
                    self.calls.append(("type", text))
                    if len(self.screens) > 1:
                        self.screens.pop(0)

                def click(self, x, y):
                    self.calls.append(("click", x, y))

            dev = Dev(screens)
            asked = []
            res = ui_agent.run(dev, "fill", 8, llm=lambda m: asked.append(1) or reply(action="done"),
                               out=lambda s: None, data={"username": "alex", "password": "Secret!1"},
                               finish_after_fill=True)
        self.assertEqual(res["status"], "FINISHED")
        self.assertEqual(asked, [])
        self.assertEqual(res["message"], "усі дані вписані й перевірені")


def greply(action: str, summary: str = "s") -> str:
    return f"<THINK> t </THINK>\nexplain:e\taction:{action}\tsummary:{summary}"


class GelabTest(unittest.TestCase):
    SIZE = (720, 1500)

    def test_render_and_snap(self):
        items = ui_agent.compact(HOME)
        txt = ui_agent.render_gelab(items, self.SIZE)
        self.assertIn('"Settings" [tap] 中心:242,846', txt)
        self.assertEqual(ui_agent.snap([242, 846], items, self.SIZE), 0)
        self.assertEqual(ui_agent.snap([242, 790], items, self.SIZE), 0)       # поруч - у межах радіуса
        self.assertIsNone(ui_agent.snap([900, 100], items, self.SIZE))          # далеко від усього

    def test_decisions(self):
        items = ui_agent.compact(form_xml())
        d = lambda a: ui_agent.gelab_to_decision(greply(a), items, self.SIZE, ["com.android.settings"])  # noqa: E731
        self.assertEqual((d("CLICK\tpoint:500,500")["action"], d("CLICK\tpoint:500,500")["index"]), ("tap", 2))
        t = d("TYPE\tvalue:alex\tpoint:500,233")
        self.assertEqual((t["action"], t["index"], t["text"]), ("type", 0, "alex"))
        self.assertIsNone(d("TYPE\tvalue:alex")["index"])                       # без точки - у поле з фокусом
        self.assertEqual(d("SLIDE\tpoint1:500,800\tpoint2:500,200")["direction"], "up")
        self.assertEqual(d("SLIDE\tpoint1:800,500\tpoint2:100,500")["direction"], "left")
        self.assertEqual(d("AWAKE\tvalue:Threads")["package"], "com.instagram.barcelona")
        self.assertEqual(d("AWAKE\tvalue:Settings")["package"], "com.android.settings")
        self.assertEqual(d("WAIT\tvalue:2")["action"], "wait")
        self.assertEqual(d("COMPLETE\treturn:ok")["action"], "done")
        self.assertEqual(d("ABORT\tvalue:no")["action"], "fail")
        self.assertIn("користувача", d("INFO\tvalue:Який пароль?")["text"])
        self.assertEqual(d("CLICK\tpoint:500,500")["_summary"], "s")
        with self.assertRaises(ValueError):
            d("CLICK\tpoint:990,990")                                            # не біля жодного елемента
        with self.assertRaises(ValueError):
            d("AWAKE\tvalue:Unknown App")

    def test_prompt_has_markup_fields_and_feedback(self):
        items = ui_agent.compact(form_xml("alex"))
        p = ui_agent.build_gelab_messages("goal", "app", items, ["step 1: type -> VERIFIED"], self.SIZE,
                                          "已输入用户名", autofill=True, allowed=["app"])[0]["content"]
        self.assertIn("当前没有屏幕截图", p)
        self.assertNotIn("当前手机屏幕截图如下", p)
        self.assertIn('"Password"=EMPTY', p)
        self.assertIn("Still EMPTY: 1", p)
        self.assertIn("已输入用户名\nSystem feedback on recent steps:\nstep 1: type -> VERIFIED", p)
        self.assertIn("Autofill is ON", p)
        self.assertIn("action:CLICK\tpoint:x,y", p)                              # рідний action space GELab

    def test_run_form_with_guard(self):
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            class Dev(FakeDevice):
                def window_size(self):
                    return (720, 1500)

                def send_keys(self, text, clear=True):
                    self.calls.append(("type", text))
                    if len(self.screens) > 1:
                        self.screens.pop(0)

            dev = Dev([form_xml(), form_xml("alex")])
            answers = iter([greply("TYPE\tvalue:alex\tpoint:500,233", "已输入用户名"),
                            greply("CLICK\tpoint:500,500"),
                            greply("COMPLETE\treturn:ok")])
            prompts, lines = [], []
            res = ui_agent.run(dev, "Log in as alex", 5, llm=lambda m: prompts.append(m[0]["content"]) or next(answers),
                               out=lines.append, fmt="gelab")
        self.assertEqual(res["status"], "FINISHED")
        self.assertIn(("type", "alex"), dev.calls)
        self.assertFalse([c for c in dev.calls if c[0] == "click" and 700 <= c[2] <= 800])   # Log in не натиснуто
        self.assertIn("BLOCKED tap", "\n".join(lines))
        self.assertIn("已输入用户名", prompts[1])                                 # summary моделі - у наступний крок
        self.assertIn("VERIFIED", prompts[1])                                    # і відгук перевірки поля

    # --- сторінка Chrome: вміст перед панеллю в дереві, обрізані й дубльовані елементи ---
    CHROME = """<hierarchy>
      <node package="com.android.chrome" class="android.webkit.WebView" text="Some page" scrollable="true" bounds="[0,160][720,1500]">
        """ + "".join(f'<node package="com.android.chrome" class="android.widget.Button" content-desc="Item {i}" clickable="true" bounds="[0,{200 + i * 10}][720,{208 + i * 10}]"/>' for i in range(80)) + """
        <node package="com.android.chrome" class="android.widget.Button" content-desc="Shot" clickable="true" bounds="[66,600][69,900]"/>
        <node package="com.android.chrome" class="android.widget.Button" content-desc="Dup" clickable="true" bounds="[100,1000][300,1100]"/>
        <node package="com.android.chrome" class="android.widget.Button" content-desc="Dup" clickable="true" bounds="[100,1000][300,1100]"/>
      </node>
      <node package="com.android.chrome" class="android.widget.EditText" text="https://example.com/very/long/address/that/eats/tokens/in/the/prompt" hint="Search or type web address" clickable="true" bounds="[92,54][508,154]"/>
      <node package="com.android.chrome" class="android.widget.ImageButton" content-desc="1 open tab, tap to switch tabs" clickable="true" bounds="[528,48][624,160]"/>
    </hierarchy>"""

    def test_compact_keeps_toolbar_drops_thin_and_duplicates(self):
        items = ui_agent.compact(self.CHROME)
        labels = [it["label"] for it in items]
        self.assertEqual(len(items), ui_agent.MAX_ITEMS)
        self.assertIn("Search or type web address", labels)                     # панель - після 80 елементів сторінки
        self.assertIn("1 open tab, tap to switch tabs", labels)
        self.assertNotIn("Shot", labels)                                         # 3 px завширшки
        self.assertLessEqual(labels.count("Dup"), 1)

    def test_view_sorted_nav_buttons_and_back(self):
        items = ui_agent.compact(self.CHROME)
        size = (720, 1600)
        view = ui_agent.gelab_view(items, size)
        self.assertEqual([v["label"] for v in view[:2]],                         # верхній ряд - першим, зліва направо
                         ["Search or type web address", "1 open tab, tap to switch tabs"])
        self.assertEqual([v.get("virtual") for v in view[-2:]], ["back", "home"])
        txt = ui_agent.render_gelab(view, size)
        self.assertIn('Back (system button', txt)
        self.assertNotIn("in/the/prompt", txt)                                   # довгий URL обрізано
        d = lambda a, e="e": ui_agent.gelab_to_decision(  # noqa: E731
            f"<THINK></THINK>\nexplain:{e}\taction:{a}\tsummary:s", items, size, ["com.android.chrome"])
        self.assertEqual(d("CLICK\tpoint:165,992")["action"], "back")
        self.assertEqual(d("CLICK\tpoint:498,992")["action"], "home")
        self.assertEqual(d("SLIDE\tpoint1:5,500\tpoint2:400,500")["action"], "back")       # жест від краю
        self.assertEqual(d("SLIDE\tpoint1:800,500\tpoint2:100,500")["direction"], "left")  # звичайна прокрутка
        self.assertEqual(d("AWAKE\tvalue:Google Chrome")["package"], "com.android.chrome")
        bar = next(it["i"] for it in items if it["label"] == "Search or type web address")
        # пояснення називає адресний рядок, а точка - на елементі сторінки: перемагає назва
        self.assertEqual(d("CLICK\tpoint:500,300", "Click the 'Search or type web address' field")["index"], bar)
        self.assertNotEqual(d("CLICK\tpoint:500,300", "Click the 'Nonexistent' button")["index"], bar)

    def test_keyboard_hidden_focus_hint_and_repeat_guard(self):
        kb = form_xml().replace("</hierarchy>", "".join(
            f'<node package="com.google.android.inputmethod.latin" class="android.view.View" content-desc="{k}" '
            f'clickable="true" bounds="[{i * 70},1300][{i * 70 + 60},1380]"/>' for i, k in enumerate("qwerty")) + "</hierarchy>")
        kb = kb.replace('hint="Username" ', 'hint="Username" focused="true" ', 1)
        items = ui_agent.compact(kb)
        self.assertFalse([it for it in items if it["label"] in ("q", "w")])      # клавіш клавіатури немає
        p = ui_agent.build_gelab_messages("g", "app", items, [], self.SIZE)[0]["content"]
        self.assertIn('"Username" is focused', p)
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            class Dev(FakeDevice):
                def window_size(self):
                    return (720, 1500)

            dev = Dev([kb])                                                      # тап нічого не змінює
            lines = []
            res = ui_agent.run(dev, "g", 10, llm=lambda m: greply("CLICK\tpoint:500,233"), out=lines.append, fmt="gelab")
        text = "\n".join(lines)
        self.assertEqual(len([c for c in dev.calls if c[0] == "click"]), 2)       # третій і далі - заблоковано
        self.assertIn("TYPE the text now", text)
        self.assertEqual(res["status"], "FAILED")
        self.assertIn("застряг", res["message"])

    def test_enter_after_typing_in_search_field_only(self):
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            items = ui_agent.compact(self.CHROME)
            bar = next(it["i"] for it in items if it["label"] == "Search or type web address")
            dev = FakeDevice([self.CHROME])
            note = ui_agent.execute(dev, {"action": "type", "index": bar, "text": "привіт світ"}, items)
            self.assertEqual(dev.calls[-2:], [("type", "привіт світ"), ("press", "enter")])
            self.assertIn("Enter", note)
            form = ui_agent.compact(form_xml())
            dev = FakeDevice([form_xml()])
            self.assertIsNone(ui_agent.execute(dev, {"action": "type", "index": 0, "text": "alex"}, form))
            self.assertNotIn(("press", "enter"), dev.calls)                      # у логін-формі - без Enter

    def test_split_numbered_task(self):
        goal = ('Open Google Chrome and perform the following actions:\n\n1. Open a new browser tab.\n'
                '2. Enter the search query: **"привіт світ"**.\n3. Scroll down.\n\nDo not skip any steps.')
        s = ui_agent.split_steps(goal)
        self.assertEqual(s, ["Open Google Chrome, then Open a new browser tab.",
                             'Enter the search query: "привіт світ".', "Scroll down. (Do not skip any steps.)"])
        self.assertEqual(ui_agent.split_steps("Open Settings"), ["Open Settings"])
        post = "Опублікуй пост:\n- пункт один\n- пункт два"                     # дефіси в тексті - не кроки
        self.assertEqual(ui_agent.split_steps(post), [post])
        g = ui_agent.subtask_goal(s, 1)
        self.assertTrue(g.startswith('Enter the search query'))
        self.assertIn("Already done before, do NOT repeat: 1. Open Google Chrome", g)

    def test_run_goes_through_subtasks(self):
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            prompts, lines = [], []
            answers = iter([greply("COMPLETE\treturn:a"), greply("WAIT\tvalue:1"),
                            greply("COMPLETE\treturn:b"), greply("COMPLETE\treturn:all")])
            res = ui_agent.run(FakeDevice([HOME]), "Do:\n1. first thing\n2. second thing\n3. third thing", 10,
                               llm=lambda m: prompts.append(m[0]["content"]) or next(answers),
                               out=lines.append, fmt="gelab")
        self.assertEqual(res["status"], "FINISHED")
        self.assertEqual(res["message"], "all")
        self.assertIn("Do: first thing", prompts[0])
        self.assertIn("second thing", prompts[1])
        self.assertIn("third thing", prompts[3])
        self.assertNotIn("third thing", prompts[0])                              # модель бачить лише свій пункт
        self.assertIn("Already done before, do NOT repeat: 1. Do: first thing", prompts[1])
        self.assertIn("暂无历史操作", prompts[1])                                 # історія пункту починається з нуля

    def test_complete_without_required_action_is_blocked_once(self):
        self.assertEqual(ui_agent.missing_action("Scroll down to the very bottom", set()), "SLIDE")
        self.assertIsNone(ui_agent.missing_action("Scroll down to the very bottom", {"swipe"}))
        self.assertEqual(ui_agent.missing_action('Enter the search query: "x"', {"tap"}), "TYPE")
        self.assertEqual(ui_agent.missing_action("Відкрий Telegram", set()), "CLICK")
        self.assertIsNone(ui_agent.missing_action("Locate the fifth result", set()))
        with mock.patch("ui_agent.time.sleep", lambda s: None), mock.patch("ui_agent.humanize.time.sleep", lambda s: None):
            dev = FakeDevice([HOME])
            answers = iter([greply("COMPLETE\treturn:x"), greply("COMPLETE\treturn:x"),       # 1: «прокрути» без свайпу
                            greply("SLIDE\tpoint1:500,800\tpoint2:500,200"), greply("COMPLETE\treturn:ok"),
                            greply("COMPLETE\treturn:end")])                                    # 2: «зачекай»
            lines, prompts = [], []
            res = ui_agent.run(dev, "Do:\n1. Scroll down to the bottom\n2. Wait a bit", 10,
                               llm=lambda m: prompts.append(m[0]["content"]) or next(answers),
                               out=lines.append, fmt="gelab")
        text = "\n".join(lines)
        self.assertEqual(text.count("BLOCKED COMPLETE: this step requires SLIDE"), 1)
        self.assertIn(("swipe", "up"), dev.calls)
        self.assertEqual(res["status"], "FINISHED")
        self.assertNotIn("BLOCKED", prompts[-1])                                 # історія нового пункту чиста


class AppLabelTest(unittest.TestCase):
    def test_known_packages_get_names_in_prompt(self):
        msgs = ui_agent.build_messages("goal", "com.instagram.barcelona", [], [],
                                       apps=["com.instagram.barcelona", "com.example.x"],
                                       allowed=["com.instagram.barcelona"])
        user = msgs[-1]["content"]
        self.assertIn("Current app: com.instagram.barcelona (Threads", user)
        self.assertIn("com.example.x", user)
        self.assertNotIn("com.example.x (", user)

    def test_unknown_package_kept_as_is(self):
        self.assertEqual(ui_agent.app_label("com.foo"), "com.foo")
