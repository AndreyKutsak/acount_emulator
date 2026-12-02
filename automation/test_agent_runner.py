"""Запуск: .venv\\Scripts\\python.exe -m unittest test_agent_runner -v"""
import sys
import threading
import time
import unittest

import agent_runner

PY = sys.executable


def wait_done(serial, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        st = agent_runner.status(serial)
        if st and not st["running"]:
            return st
        time.sleep(0.05)
    raise AssertionError("агент не завершився")


class AgentRunnerTest(unittest.TestCase):
    def test_collects_log_and_calls_on_done(self):
        done = threading.Event()
        agent_runner.start("t-ok", "ціль", 5, on_done=done.set,
                           cmd=[PY, "-c", "print('крок 1'); print('крок 2')"])
        st = wait_done("t-ok")
        self.assertTrue(done.wait(2))
        self.assertEqual(st["returncode"], 0)
        self.assertEqual(st["log"], ["крок 1", "крок 2"])

    def test_failure_returncode(self):
        agent_runner.start("t-fail", "x", 1, cmd=[PY, "-c", "import sys; sys.exit(3)"])
        self.assertEqual(wait_done("t-fail")["returncode"], 3)

    def test_second_start_rejected_while_running_and_stop_works(self):
        agent_runner.start("t-run", "x", 1, cmd=[PY, "-c", "import time; time.sleep(30)"])
        with self.assertRaises(RuntimeError):
            agent_runner.start("t-run", "y", 1, cmd=[PY, "-c", "pass"])
        self.assertTrue(agent_runner.stop("t-run"))
        st = wait_done("t-run")
        self.assertTrue(st["stopped"])
        self.assertFalse(agent_runner.stop("t-run"))     # вже не працює

    def test_steps_are_clamped_and_empty_goal_rejected(self):
        job = agent_runner.start("t-clamp", "x", 999, cmd=[PY, "-c", "pass"])
        self.assertEqual(job.steps, 60)
        wait_done("t-clamp")
        with self.assertRaises(ValueError):
            agent_runner.start("t-empty", "   ", 5, cmd=[PY, "-c", "pass"])

    def test_status_of_unknown_serial_is_none(self):
        self.assertIsNone(agent_runner.status("never-started"))


if __name__ == "__main__":
    unittest.main()
