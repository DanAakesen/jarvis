import unittest

import plan_status
import project_board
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

    def test_a_draft_link_alone_is_not_work_and_not_ready(self):
        pulls = [{"body": "Closes #2294\nCloses #2424", "draft": True}]
        self.assertEqual(project_board.desired_status(labelled(2294, "enhancement"), pulls), "Backlog")
        self.assertEqual(project_board.desired_status(labelled(2424, "CopilotLocal"), pulls), "In progress")
        self.assertEqual(project_board.desired_status(labelled(2424, "needs-decision"), pulls), "Needs Dan")

    def test_ready_pull_request_wins_over_the_claim(self):
        pulls = [{"body": "Fixes #12", "draft": False}]
        self.assertEqual(project_board.desired_status(labelled(12, "CopilotLocal"), pulls), "In review")

    def test_awaiting_test_is_dans_over_a_claim_a_pull_request_and_an_old_decision_label(self):
        issue = labelled(2716, "awaiting-test", "needs-decision", "CopilotLocal")
        pulls = [{"body": "Fixes #2716", "draft": False}]
        self.assertEqual(project_board.desired_status(issue, pulls), "Needs Dan")


if __name__ == "__main__":
    unittest.main()
