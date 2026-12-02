"""Запуск: .venv\\Scripts\\python.exe -m unittest test_local_llm -v"""
import os
import unittest
from unittest import mock

import requests

import local_llm
import ui_agent


def resp(status=200, payload=None, text=""):
    return mock.Mock(status_code=status, json=lambda: payload or {}, text=text)


class ColibriTest(unittest.TestCase):
    def setUp(self):
        local_llm._model_cache.clear()
        p = mock.patch.dict(os.environ, {}, clear=False)
        p.start()
        os.environ.pop("COLIBRI_MODEL", None)
        self.addCleanup(p.stop)
        self.addCleanup(local_llm._model_cache.clear)
        s = mock.patch("local_llm.time.sleep", lambda s: None)
        s.start()
        self.addCleanup(s.stop)

    def test_model_from_server_once(self):
        get = mock.Mock(return_value=resp(payload={"data": [{"id": "served-model"}]}))
        with mock.patch("requests.get", get):
            self.assertEqual(local_llm.colibri_model(), "served-model")
            self.assertEqual(local_llm.colibri_model(), "served-model")
        self.assertEqual(get.call_count, 1)
        self.assertTrue(get.call_args[0][0].endswith("/v1/models"))

    def test_explicit_and_env_model_skip_server(self):
        with mock.patch("requests.get", side_effect=AssertionError("no request")):
            self.assertEqual(local_llm.colibri_model("m1"), "m1")
            with mock.patch.dict(os.environ, {"COLIBRI_MODEL": "m2"}):
                self.assertEqual(local_llm.colibri_model(), "m2")

    def test_server_down_is_clear_error(self):
        with mock.patch("requests.get", side_effect=requests.ConnectionError("refused")):
            with self.assertRaisesRegex(RuntimeError, "Colibrì недоступний"):
                local_llm.colibri_model()

    def test_body_avoids_max_tokens_and_response_format(self):
        body = local_llm.colibri_body([{"role": "user", "content": "x"}], "m", max_tokens=300)
        self.assertEqual(body["max_completion_tokens"], 300)
        self.assertNotIn("max_tokens", body)              # на max_tokens рушій Colibrì падає
        self.assertNotIn("response_format", body)         # не підтримується
        self.assertIs(body["enable_thinking"], False)
        self.assertIs(body["stream"], False)

    def test_chat_retries_engine_restart_then_answers(self):
        answers = [resp(500, text="engine_error"), requests.ConnectionError("down"),
                   resp(payload={"choices": [{"message": {"content": '{"action":"wait"}'}}]})]

        def fake_post(url, json=None, timeout=None):
            self.assertTrue(url.endswith("/v1/chat/completions"))
            a = answers.pop(0)
            if isinstance(a, Exception):
                raise a
            return a

        with mock.patch("requests.post", fake_post):
            self.assertEqual(local_llm.colibri_chat([{"role": "user", "content": "x"}], "m"), '{"action":"wait"}')
        self.assertEqual(answers, [])

    def test_chat_client_error_not_retried(self):
        post = mock.Mock(return_value=resp(400, text="model_not_found"))
        with mock.patch("requests.post", post):
            with self.assertRaisesRegex(RuntimeError, "Colibrì 400"):
                local_llm.colibri_chat([{"role": "user", "content": "x"}], "m")
        self.assertEqual(post.call_count, 1)


class AgentsUseColibriTest(unittest.TestCase):
    def test_ui_agent_chat_goes_to_colibri(self):
        with mock.patch("local_llm.colibri_chat", return_value="{}") as col:
            self.assertEqual(ui_agent.chat([{"role": "user", "content": "x"}], model=""), "{}")
            ui_agent.chat([], model="gelab-zero-colibri")
        self.assertIsNone(col.call_args_list[0][0][1])    # порожня назва -> модель, яку обслуговує Colibrì
        self.assertEqual(col.call_args_list[0].kwargs["max_tokens"], 300)
        self.assertEqual(col.call_args_list[1].kwargs["max_tokens"], 512)   # формат GELab довший

    def test_image_message_is_openai_format(self):
        m = local_llm.image_message("look", "QUJD")
        self.assertEqual(m["content"][0], {"type": "text", "text": "look"})
        self.assertEqual(m["content"][1]["image_url"]["url"], "data:image/png;base64,QUJD")


class ClaudeTest(unittest.TestCase):
    def setUp(self):
        self.client = mock.Mock()
        p = mock.patch.object(local_llm, "_claude", return_value=self.client)
        p.start()
        self.addCleanup(p.stop)
        u = mock.patch.dict(local_llm.USAGE, {"requests": 0, "input": 0, "output": 0}, clear=True)
        u.start()
        self.addCleanup(u.stop)

    def reply(self, text="{}", stop_reason="end_turn", inp=1500, out=60):
        self.client.messages.create.return_value = mock.Mock(
            content=[mock.Mock(type="text", text=text)], stop_reason=stop_reason, stop_details=None,
            usage=mock.Mock(input_tokens=inp, output_tokens=out))

    def test_routing_by_name(self):
        self.assertTrue(local_llm.is_claude("claude-haiku-5-5"))
        self.assertFalse(local_llm.is_claude("inkling-2-mini-colibri"))
        self.assertFalse(local_llm.is_claude(""))
        self.reply('{"action":"wait"}')
        with mock.patch("local_llm.colibri_chat", side_effect=AssertionError("not colibri")):
            self.assertEqual(local_llm.chat([{"role": "user", "content": "x"}], "claude-haiku-5-5"),
                             '{"action":"wait"}')

    def test_request_shape(self):
        self.reply()
        msgs = [{"role": "system", "content": "SYS"}, {"role": "user", "content": "task"}]
        local_llm.claude_chat(msgs, "claude-haiku-5-5", 300)
        kw = self.client.messages.create.call_args.kwargs
        self.assertEqual(kw["system"], "SYS")
        self.assertEqual(kw["messages"], [{"role": "user", "content": "task"}])
        self.assertEqual(kw["thinking"], {"type": "disabled"})     # крок агента - короткий JSON
        self.assertEqual(kw["max_tokens"], 300)
        self.assertNotIn("temperature", kw)                         # Haiku 5.5: лише стандартне значення

    def test_image_converted_to_base64_block(self):
        self.reply("Red")
        local_llm.claude_chat([local_llm.image_message("color?", "QUJD")], "claude-haiku-5-5", 16)
        content = self.client.messages.create.call_args.kwargs["messages"][0]["content"]
        self.assertEqual(content[0], {"type": "text", "text": "color?"})
        self.assertEqual(content[1], {"type": "image", "source": {
            "type": "base64", "media_type": "image/png", "data": "QUJD"}})

    def test_usage_and_cost(self):
        self.reply(inp=45000, out=1800)
        local_llm.claude_chat([{"role": "user", "content": "x"}], "claude-haiku-5-5")
        line = local_llm.usage_line()
        self.assertIn("вхід=45000 вихід=1800", line)
        self.assertIn("$0.0054", line)                              # 45000*0.10/1M + 1800*0.50/1M

    def test_refusal_is_error(self):
        self.reply(stop_reason="refusal")
        with self.assertRaisesRegex(RuntimeError, "відмовився"):
            local_llm.claude_chat([{"role": "user", "content": "x"}], "claude-haiku-5-5")

    def test_bad_key_explains_env(self):
        import anthropic
        err = anthropic.AuthenticationError("bad key", response=mock.Mock(status_code=401, headers={}), body=None)
        self.client.messages.create.side_effect = err
        with self.assertRaisesRegex(RuntimeError, "ANTHROPIC_API_KEY"):
            local_llm.claude_chat([{"role": "user", "content": "x"}], "claude-haiku-5-5")


class DefaultModelTest(unittest.TestCase):
    def test_specific_variable_wins_then_agent_model(self):
        with mock.patch.dict(os.environ, {"UI_AGENT_MODEL": "m1", "AGENT_MODEL": "claude-haiku-5-5"}):
            self.assertEqual(local_llm.default_model("UI_AGENT_MODEL"), "m1")
        with mock.patch.dict(os.environ, {"UI_AGENT_MODEL": "", "AGENT_MODEL": "claude-haiku-5-5"}):
            self.assertEqual(local_llm.default_model("UI_AGENT_MODEL"), "claude-haiku-5-5")
        with mock.patch.dict(os.environ, {"AGENT_MODEL": ""}):
            self.assertEqual(local_llm.default_model("UI_AGENT_MODEL_UNSET"), "")


class AvailableModelsTest(unittest.TestCase):
    def test_claude_needs_key_colibri_lists_served(self):
        get = mock.Mock(return_value=resp(payload={"data": [{"id": "inkling-2-mini-colibri"}]}))
        with mock.patch("requests.get", get),                 mock.patch.object(local_llm, "_env_file_values", return_value={"AGENT_MODEL": "claude-haiku-5-5",
                                                                               "ANTHROPIC_API_KEY": ""}),                 mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ANTHROPIC_API_KEY", None)
            r = local_llm.available_models()
        self.assertEqual(r["default"], "claude-haiku-5-5")
        claude, colibri, *deepseek = r["models"]        # DeepSeek додається в кінець списку
        self.assertEqual([m["provider"] for m in deepseek], ["deepseek"] * 3)
        self.assertEqual((claude["id"], claude["ready"]), ("claude-haiku-5-5", False))
        self.assertIn("ANTHROPIC_API_KEY", claude["hint"])
        self.assertEqual((colibri["id"], colibri["ready"]), ("inkling-2-mini-colibri", True))

    def test_key_in_env_file_makes_claude_ready_and_colibri_down_is_hinted(self):
        with mock.patch("requests.get", side_effect=requests.ConnectionError("refused")),                 mock.patch.object(local_llm, "_env_file_values", return_value={"ANTHROPIC_API_KEY": "sk-x"}):
            r = local_llm.available_models()
        self.assertTrue(r["models"][0]["ready"])
        self.assertEqual(r["models"][1]["id"], "")
        self.assertFalse(r["models"][1]["ready"])
        self.assertIn("Colibrì недоступний", r["models"][1]["hint"])


if __name__ == "__main__":
    unittest.main()
