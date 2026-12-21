import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from hermetic import setUpModule  # noqa: F401

import live_trial_configuration as cfg


def backends(*live):
    return [{"name": "ca-jarvis-backend-fixture", "live": list(live)}]


def env(name, value):
    return {"name": name, "value": value}


class LiveTrialConfigurationTest(unittest.TestCase):
    pair = (env(cfg.DEPLOYMENT_ENV, "gpt-live-1.2"), env(cfg.BACKEND_ENV, "gpt-6-luna"))

    def test_an_explicit_pair_is_carried_into_the_next_deployment(self):
        self.assertEqual(cfg.configuration(backends(*self.pair)),
                         {"deployment": "gpt-live-1.2", "backendDeployment": "gpt-6-luna"})
        self.assertEqual(cfg.configuration(backends(*reversed(self.pair))),
                         {"deployment": "gpt-live-1.2", "backendDeployment": "gpt-6-luna"})

    def test_an_unconfigured_or_deliberately_removed_trial_stays_off(self):
        self.assertEqual(cfg.configuration([]), {})
        self.assertEqual(cfg.configuration(backends()), {})
        self.assertEqual(cfg.configuration(backends(env(cfg.DEPLOYMENT_ENV, " "), env(cfg.BACKEND_ENV, ""))), {})

    def test_a_pair_the_backend_would_refuse_is_never_reapplied_or_dropped_silently(self):
        invalid = [
            backends(self.pair[0]),
            backends(self.pair[1]),
            backends(env(cfg.DEPLOYMENT_ENV, "gpt-live-1.2"), env(cfg.BACKEND_ENV, " ")),
            backends(env(cfg.DEPLOYMENT_ENV, cfg.REALTIME_DEPLOYMENT), self.pair[1]),
            backends(self.pair[0], env(cfg.BACKEND_ENV, cfg.REALTIME_DEPLOYMENT)),
            backends(env(cfg.DEPLOYMENT_ENV, "not a name"), self.pair[1]),
            backends(env(cfg.DEPLOYMENT_ENV, "a" * 65), self.pair[1]),
            backends(*self.pair, self.pair[0]),
            backends(self.pair[0], {"name": cfg.BACKEND_ENV, "secretRef": "live-backend"}),
            backends(*self.pair, env("JARVIS_VOICE_AGENT_NAME", "jarvis-pi-live")),
            [{"name": "ca-jarvis-backend-fixture"}],
            backends(*self.pair) * 2,
            {"not": "a list"},
        ]
        for case in invalid:
            with self.assertRaises(cfg.InvalidConfiguration, msg=case):
                cfg.configuration(case)

    def test_cli_prints_only_the_pair_and_no_value_on_failure(self):
        script = str(Path(__file__).parents[1] / "live_trial_configuration.py")
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "backends.json"

            def run(items):
                source.write_text(json.dumps(items), encoding="utf-8")
                return subprocess.run([sys.executable, script, "--backends", str(source)],
                                      capture_output=True, text=True, check=False)

            enabled = run(backends(*self.pair))
            self.assertEqual((enabled.returncode, json.loads(enabled.stdout)),
                             (0, {"deployment": "gpt-live-1.2", "backendDeployment": "gpt-6-luna"}))
            self.assertEqual(run([]).stdout.strip(), "{}")
            self.assertEqual(run(backends()).stdout.strip(), "{}")
            half = run(backends(env(cfg.DEPLOYMENT_ENV, "private-name")))
            self.assertEqual((half.returncode, half.stdout), (1, ""))
            self.assertNotIn("private-name", half.stderr)
            self.assertIn("::error::", half.stderr)


if __name__ == "__main__":
    unittest.main()
