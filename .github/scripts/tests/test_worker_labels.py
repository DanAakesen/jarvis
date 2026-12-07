import contextlib
import io
import os
import unittest
from unittest import mock

import plan_status
import project_board
import worker_label
from hermetic import setUpModule  # noqa: F401

CLAIM_LABELS = ("Codex", "Copilot", "CopilotLocal", "Dan", "Jarvis")


def labelled(number: int, *names: str, **extra) -> dict:
    return {"number": number, "state": "open", "labels": [{"name": name} for name in names], **extra}


class PlanStatusClaimTests(unittest.TestCase):
    def test_every_worker_label_claims_an_open_issue(self):
        for name in CLAIM_LABELS:
            with self.subTest(label=name):
                self.assertEqual(plan_status.task_status("Not started", labelled(7, name), []), "In progress")

    def test_unclaimed_open_issue_has_not_started(self):
        self.assertEqual(plan_status.task_status("Not started", labelled(7, "P0"), []), "Not started")

    def test_label_on_a_closed_issue_is_not_a_claim(self):
        issue = labelled(7, "CopilotLocal", state="closed", state_reason="not_planned")
        self.assertEqual(plan_status.task_status("Not started", issue, []), "Not started")

    def test_issue_template_names_the_local_label_and_reserves_copilot(self):
        task = {"id": "P0-01", "task": "Do it", "acceptance": "Done", "depends_on": "", "dependencies": []}
        body = plan_status.issue_body(task, "acme/app")
        claim = next(line for line in body.splitlines() if line.startswith("Claim this issue first"))
        for name in ("Codex", "CopilotLocal", "Dan", "Jarvis"):
            self.assertIn(f"`{name}`", claim)
        self.assertIn("never set it by hand", claim)


class ProjectBoardClaimTests(unittest.TestCase):
    def test_every_worker_label_moves_an_open_issue_to_in_progress(self):
        for name in CLAIM_LABELS:
            with self.subTest(label=name):
                self.assertEqual(project_board.desired_status(labelled(12, name), []), "In progress")

    def test_unlabelled_issue_is_ready(self):
        self.assertEqual(project_board.desired_status(labelled(12), []), "Ready")

    def test_ready_pull_request_wins_over_the_claim(self):
        pulls = [{"body": "Fixes #12", "draft": False}]
        self.assertEqual(project_board.desired_status(labelled(12, "CopilotLocal"), pulls), "In review")


class WorkerLabelTests(unittest.TestCase):
    def test_copilot_local_alone_never_schedules_a_change(self):
        self.assertEqual(worker_label.label_changes([labelled(5, "CopilotLocal")], []), [])

    def test_copilot_label_is_added_for_an_open_copilot_pull_request_and_keeps_copilot_local(self):
        pulls = [{"body": "Fixes #5", "state": "open"}]
        self.assertEqual(worker_label.label_changes([labelled(5, "CopilotLocal")], pulls), [(5, True)])

    def test_copilot_label_is_removed_when_no_longer_wanted_and_keeps_copilot_local(self):
        issue = labelled(5, "Copilot", "CopilotLocal")
        self.assertEqual(worker_label.label_changes([issue], []), [(5, False)])

    def test_copilot_label_follows_the_assignment(self):
        issue = labelled(5, assignees=[{"login": "Copilot"}])
        self.assertEqual(worker_label.label_changes([issue], []), [(5, True)])

    def test_main_only_ever_writes_the_copilot_label(self):
        issues = [
            labelled(1, "Copilot", "CopilotLocal"),
            labelled(2, "CopilotLocal"),
            labelled(3, assignees=[{"login": "Copilot"}]),
        ]
        pulls = [{"user": {"login": "someone"}, "body": "Fixes #2", "state": "open"}]
        calls = []

        def rest_list(path, token):
            return issues if "/issues?" in path else pulls

        def request(method, url, token, payload=None):
            calls.append((method, url, payload))
            return None, ""

        environment = {"REPOSITORY": "acme/app", "GH_TOKEN": "token"}
        with mock.patch.dict(os.environ, environment), \
                mock.patch.object(worker_label, "rest_list", rest_list), \
                mock.patch.object(worker_label, "_request", request), \
                contextlib.redirect_stdout(io.StringIO()):
            worker_label.main()

        base = f"{worker_label.API}/repos/acme/app/issues"
        self.assertEqual(calls, [
            ("DELETE", f"{base}/1/labels/Copilot", None),
            ("POST", f"{base}/3/labels", {"labels": ["Copilot"]}),
        ])
        self.assertNotIn("CopilotLocal", repr(calls))


if __name__ == "__main__":
    unittest.main()
