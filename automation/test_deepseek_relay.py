"""Запуск: .venv\\Scripts\\python.exe -m unittest test_deepseek_relay -v"""
import threading
import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

import deepseek_relay
import local_llm
from deepseek_relay import Relay, RelayError

H = {"X-DeepSeek-Relay": "1"}


def extension(relay: Relay, answer=lambda job: {"text": "відповідь на: " + job["prompt"]}):
    """Імітація розширення: опитує чергу в потоці й відповідає на запити."""
    stop = threading.Event()
    done: list[dict] = []

    def run():
        while not stop.is_set():
            job = relay.next_job(wait=0.3)
            if job:
                done.append(job)
                relay.finish(job["id"], answer(job).get("text"), answer(job).get("error"))

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return stop, done


class RelayTest(unittest.TestCase):
    def test_not_connected_fails_fast(self):
        with self.assertRaises(RelayError) as cm:
            Relay().submit("hi", "deepseek-chat", timeout=1)
        self.assertIn("не підключене", str(cm.exception))

    def test_roundtrip(self):
        r = Relay()
        r.next_job(wait=0)                         # розширення «зареєструвалось» опитом
        stop, done = extension(r)
        try:
            self.assertEqual(r.submit("привіт", "deepseek-reasoner", timeout=5), "відповідь на: привіт")
        finally:
            stop.set()
        self.assertEqual(done[0]["model"], "deepseek-reasoner")

    def test_extension_error_is_raised(self):
        r = Relay()
        r.next_job(wait=0)
        stop, _ = extension(r, lambda job: {"error": "DeepSeek відхилив токен"})
        try:
            with self.assertRaises(RelayError) as cm:
                r.submit("x", "deepseek-chat", timeout=5)
        finally:
            stop.set()
        self.assertEqual(str(cm.exception), "DeepSeek відхилив токен")

    def test_timeout_and_stale_job_is_skipped(self):
        r = Relay()
        r.next_job(wait=0)
        with self.assertRaises(RelayError) as cm:
            r.submit("завис", "deepseek-chat", timeout=0.2)   # розширення не бере запит
        self.assertIn("не відповів", str(cm.exception))
        self.assertIsNone(r.next_job(wait=0.3))                # застарілий запит розширенню не віддається

    def test_connected_while_job_in_flight(self):
        r = Relay()
        r.next_job(wait=0)
        r._last_poll -= 1000                                   # опит давно не було...
        self.assertFalse(r.connected())
        t = threading.Thread(target=lambda: r.submit.__self__ and None)
        r._taken.add("x")                                      # ...але розширення саме виконує запит
        self.assertTrue(r.connected())
        t.start(); t.join()

    def test_result_for_unknown_job_not_accepted(self):
        self.assertFalse(Relay().finish("нема", "t", None))


class HttpTest(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(deepseek_relay.router)
        self.client = TestClient(app)
        p = mock.patch.object(deepseek_relay, "RELAY", Relay())
        p.start()
        self.addCleanup(p.stop)

    def test_header_required(self):
        for method, path in (("get", "/deepseek/status"), ("get", "/deepseek/next"),
                             ("post", "/deepseek/chat"), ("post", "/deepseek/result/x")):
            r = getattr(self.client, method)(path)
            self.assertEqual(r.status_code, 403, path)

    def test_chat_without_extension_is_503_with_hint(self):
        r = self.client.post("/deepseek/chat", headers=H, json={"prompt": "hi"})
        self.assertEqual(r.status_code, 503)
        self.assertIn("розширення", r.json()["detail"])

    def test_next_returns_204_when_idle(self):
        with mock.patch.object(deepseek_relay, "POLL_WAIT", 0.2):
            self.assertEqual(self.client.get("/deepseek/status", headers=H).json(), {"connected": False})
            self.assertEqual(deepseek_relay.RELAY.next_job(wait=0.1), None)
            self.assertTrue(self.client.get("/deepseek/status", headers=H).json()["connected"])

    def test_full_flow_over_http(self):
        deepseek_relay.RELAY.next_job(wait=0)
        out = {}
        t = threading.Thread(target=lambda: out.update(
            self.client.post("/deepseek/chat", headers=H, json={"prompt": "2+2", "model": "deepseek-chat"}).json()))
        t.start()
        job = None
        for _ in range(50):
            job = deepseek_relay.RELAY.next_job(wait=0.2)
            if job:
                break
        self.assertEqual(job["prompt"], "2+2")
        r = self.client.post(f"/deepseek/result/{job['id']}", headers=H, json={"text": "4"})
        self.assertEqual(r.json(), {"accepted": True})
        t.join(5)
        self.assertEqual(out, {"text": "4"})


class LocalLlmDeepseekTest(unittest.TestCase):
    def test_model_detection(self):
        self.assertTrue(local_llm.is_deepseek("deepseek-chat"))
        self.assertTrue(local_llm.is_deepseek(" DeepSeek-Reasoner "))
        self.assertFalse(local_llm.is_deepseek("claude-haiku-5-5"))
        self.assertFalse(local_llm.is_deepseek(None))

    def test_prompt_system_plus_single_user(self):
        p = local_llm.deepseek_prompt([{"role": "system", "content": "SYS"}, {"role": "user", "content": "Q"}])
        self.assertEqual(p, "SYS\n\nQ")

    def test_prompt_multi_turn_gets_roles(self):
        p = local_llm.deepseek_prompt([{"role": "user", "content": "a"}, {"role": "assistant", "content": "b"},
                                       {"role": "user", "content": "c"}])
        self.assertEqual(p, "User:\na\n\nAssistant:\nb\n\nUser:\nc")

    def test_prompt_rejects_images(self):
        msg = local_llm.image_message("що на екрані", "AAAA")
        with self.assertRaises(ValueError) as cm:
            local_llm.deepseek_prompt([msg])
        self.assertIn("зображень", str(cm.exception))

    def test_chat_dispatches_and_posts_to_bridge(self):
        resp = mock.Mock(status_code=200, json=lambda: {"text": "ok"}, text="")
        with mock.patch("requests.post", return_value=resp) as post:
            out = local_llm.chat([{"role": "user", "content": "hi"}], "deepseek-expert")
        self.assertEqual(out, "ok")
        url = post.call_args[0][0]
        self.assertTrue(url.endswith("/deepseek/chat"))
        self.assertEqual(post.call_args[1]["headers"], H)
        self.assertEqual(post.call_args[1]["json"]["model"], "deepseek-expert")

    def test_bridge_error_detail_is_surfaced(self):
        resp = mock.Mock(status_code=503, json=lambda: {"detail": "розширення не підключене"}, text="")
        with mock.patch("requests.post", return_value=resp):
            with self.assertRaises(RuntimeError) as cm:
                local_llm.chat([{"role": "user", "content": "hi"}], "deepseek-chat")
        self.assertIn("розширення не підключене", str(cm.exception))

    def test_bridge_down(self):
        import requests
        with mock.patch("requests.post", side_effect=requests.ConnectionError("refused")):
            with self.assertRaises(RuntimeError) as cm:
                local_llm.chat([{"role": "user", "content": "hi"}], "deepseek-chat")
        self.assertIn("міст недоступний", str(cm.exception))

    def test_models_listed_with_readiness(self):
        with mock.patch.object(deepseek_relay, "RELAY", Relay()):
            models = {m["id"]: m for m in local_llm.available_models()["models"] if m["provider"] == "deepseek"}
            self.assertEqual(set(models), {"deepseek-chat", "deepseek-reasoner", "deepseek-expert"})
            self.assertFalse(models["deepseek-chat"]["ready"])
            self.assertIn("розширення", models["deepseek-chat"]["hint"])
            deepseek_relay.RELAY.next_job(wait=0)
            models = {m["id"]: m for m in local_llm.available_models()["models"] if m["provider"] == "deepseek"}
            self.assertTrue(models["deepseek-chat"]["ready"])

    def test_describe(self):
        name, where = local_llm.describe("deepseek-chat")
        self.assertEqual(name, "deepseek-chat")
        self.assertIn("DeepSeek", where)


if __name__ == "__main__":
    unittest.main()
