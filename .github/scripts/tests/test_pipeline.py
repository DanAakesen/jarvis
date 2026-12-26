import copy
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from pipeline_evidence import ci_evidence
from hermetic import setUpModule  # noqa: F401
from pipeline_impact import (
    CHECKS, PARTS, deploy_parts, pi_agent_inputs_changed, require_results, selection, workflow_recipe,
)
from release_state import (
    budget_contacts_match, component_selection, mirror_wait_needed, pi_agent_needed, prepare, qualify,
    record, select,
)
from smoke_reasons import CHECK_IDS, report_ok, safe_report

ROOT = Path(__file__).resolve().parents[3]
CONTEXT = {"schema": 1, "source": "a" * 40, "tree": "b" * 40, "run": 42, "attempt": 1}
INPUTS = dict.fromkeys(PARTS, "c" * 64)
VERSIONS = {
    "infra": {"deployment": "jarvis-infra"},
    "backend": {"image": "fixture.azurecr.io/jarvis-backend@sha256:" + "d" * 64,
                "revision": "backend--0001"},
    "web": {"source": "a" * 40, "bundle": "e" * 64},
    "agent": {"image": "fixture.azurecr.io/jarvis-agent@sha256:" + "f" * 64, "version": "12"},
}
ENV = {
    "GITHUB_RUN_ID": "42", "GITHUB_RUN_ATTEMPT": "1", "GITHUB_SHA": "a" * 40,
    "RELEASE_CONFIGURATION": '{"fixture":"synthetic"}',
}


def previous():
    return {**CONTEXT, "kind": "deployment", "applied_head": CONTEXT["source"],
            "accepted": False, "components": {
        part: {"state": "applied", "fingerprint": INPUTS[part],
               "version": copy.deepcopy(VERSIONS[part]), "origin": CONTEXT.copy(),
               **({"revision_origin": CONTEXT.copy()} if part == "backend" else {})}
        for part in PARTS
    }}


def smoke():
    return {"entries": [{"id": check, "status": "ok"} for check in sorted(CHECK_IDS)]}


class QualificationTests(unittest.TestCase):
    def test_daily_reference_change_only_runs_the_default_python_checks(self):
        selected = selection(["docs/reference/daily-v182/daily-source-schema.sql"])
        self.assertEqual({check for check, needed in selected.items() if needed}, {"python"})

    def test_agent_manifest_change_still_qualifies_the_live_agent(self):
        selected = selection(["agents/jarvis/requirements.txt"])
        self.assertTrue(selected["jarvis-agent"])
        self.assertTrue(selected["python"])

    def test_retired_proactive_mockup_is_not_a_deployment_input(self):
        self.assertEqual(deploy_parts("idea.proactive.html"), set())
        self.assertEqual(deploy_parts("apps/web/index.html"), {"web"})
        selected = selection(["idea.proactive.html"])
        self.assertEqual({check for check, needed in selected.items() if needed}, {"python"})

    def test_pi_skill_copied_into_the_backend_image_selects_backend_deploy(self):
        for bundled in ("agents/pi/skills/jarvis-brain/SKILL.md", "agents/pi/skills/jarvis-workers/SKILL.md",
                        "agents/pi/voice-instructions.md"):
            self.assertEqual(deploy_parts(bundled), {"backend"}, bundled)
            self.assertTrue(selection([bundled])["backend"], bundled)
        for other in ("agents/pi/instructions.md",):
            self.assertEqual(deploy_parts(other), set())
            selected = selection([other])
            self.assertEqual({c for c, on in selected.items() if on}, {"backend", "python"}, other)

    def test_shared_agent_contracts_feed_both_backend_and_agent_deploys(self):
        self.assertEqual(deploy_parts("agents/jarvis/identity-contract.json"), {"backend", "agent"})

    def test_paths_outside_production_feed_no_part(self):
        for path in ("apps/ios/Jarvis/App.swift", "apps/windows/src/main.ts", ".agents/skills/jarvis-design/SKILL.md",
                     ".agents/skills/jarvis-design/reference.html", ".github/workflows/ios-ci.yml",
                     ".github/workflows/watch-build.yml", ".github/scripts/ios_design_guard.py",
                     "runner/src/index.ts", "pc-bridge/x.py", "scripts/anything.sh", "some-new-root-file.txt"):
            self.assertEqual(deploy_parts(path), set(), path)
        self.assertTrue(selection([".agents/skills/jarvis-design/SKILL.md"])["python"])
        self.assertFalse(any(selection([".agents/skills/jarvis-design/SKILL.md"])[c] for c in CHECKS if c != "python"))
        self.assertEqual(deploy_parts(".github/scripts/pi_backend_configuration.py"), {"infra"})
        self.assertEqual(deploy_parts(".github/scripts/live_trial_configuration.py"), {"infra"})

    def test_mirror_path_rule_also_runs_the_backend_drift_test(self):
        engine = selection(["apps/vault-mirror/src/engine/normalize.ts"])
        self.assertTrue(engine["vault-mirror"] and engine["backend"])
        other = selection(["apps/vault-mirror/src/main.ts"])
        self.assertTrue(other["vault-mirror"])
        self.assertFalse(other["backend"])

    def test_iphone_build_runs_only_for_files_the_app_is_built_from(self):
        for changed in (["apps/ios/Jarvis/App.swift"], ["apps/ios/project.yml", "apps/backend/src/x.ts"],
                        [".github/workflows/ios-ci.yml"], [".github/workflows/ci.yml"],
                        [".github/scripts/pipeline_impact.py"], ["some-new-root-file.txt"]):
            self.assertTrue(selection(changed)["ios"], changed)
        self.assertEqual({c for c, on in selection(None).items() if on}, set(CHECKS))
        for changed in (["apps/backend/src/x.ts", "db/migrations/1.sql"], ["infra/main.bicep"],
                        ["apps/windows/src/main.ts"], ["agents/jarvis/app.py"], ["agents/pi/instructions.md"],
                        ["docs/ios/integration-contract.md", "docs/architecture.md", "README.md"],
                        ["docs/features.md"], ["packages/contracts/src/x.ts"]):
            self.assertFalse(selection(changed)["ios"], changed)
        self.assertTrue(selection(["apps/backend/src/x.ts"])["backend"])
        self.assertTrue(selection(["infra/main.bicep"])["infra"])
        self.assertEqual({c for c, on in selection(["docs/ios/integration-contract.md"]).items() if on}, {"python"})

    def test_missing_recipe_fails_closed(self):
        for source in ("nothing", "jobs:\n  smoke:\n    run: true"):
            with self.assertRaises(ValueError):
                workflow_recipe(source, "backend")

    def test_selected_failure_cancel_skip_or_missing_cannot_pass(self):
        selected = selection(["apps/web/src/App.tsx"])
        results = {key: {"result": "success" if value else "skipped"}
                   for key, value in selected.items()}
        self.assertTrue(require_results(results, selected))
        for key, status in (("web", "failure"), ("web", "cancelled"), ("web", "skipped"),
                            ("backend", "success"), ("python", "skipped")):
            changed = copy.deepcopy(results)
            changed[key]["result"] = status
            self.assertFalse(require_results(changed, selected))
        self.assertFalse(require_results({}, selected))

    def test_ci_receipt_is_exact_and_failure_is_not_success_shaped(self):
        selected = selection(None)
        results = {key: {"result": "success"} for key in ("plan", *CHECKS)}
        self.assertTrue(ci_evidence(results, selected, CONTEXT, {})["qualified"])
        for key in ("plan", *CHECKS):
            broken = copy.deepcopy(results)
            broken[key]["result"] = "skipped"
            self.assertFalse(ci_evidence(broken, selected, CONTEXT, {})["qualified"])
        self.assertFalse(ci_evidence(results, {}, CONTEXT, {})["qualified"])

    def test_release_requires_successful_matching_tree_head_and_pr(self):
        pull = {"number": 9, "merged_at": "now", "base": {"ref": "main"},
                "head": {"sha": "e" * 40}}
        run = {"id": 1, "head_sha": "e" * 40, "conclusion": "success", "run_attempt": 1,
               "event": "pull_request"}
        receipt = {**CONTEXT, "kind": "qualification", "qualified": True,
                   "pull_request": 9, "head": "e" * 40, "evidence_artifact": {"id": 2}}
        for field, bad in ((None, None), ("tree", "c" * 40), ("qualified", False),
                           ("pull_request", 8), ("head", "d" * 40)):
            candidate = receipt | ({field: bad} if field else {})
            with (patch("release_state.git", return_value=CONTEXT["tree"]),
                  patch("release_state.api", side_effect=[[pull], {"workflow_runs": [run]}]),
                  patch("release_state.artifact", return_value=candidate)):
                if field:
                    with self.assertRaisesRegex(RuntimeError, "qualification"):
                        qualify(CONTEXT["source"])
                else:
                    self.assertEqual(qualify(CONTEXT["source"])["run"], 1)


    def test_release_queries_exact_head_without_github_status_filter(self):
        pull = {"number": 9, "merged_at": "now", "base": {"ref": "main"},
                "head": {"sha": "e" * 40}}
        run = {"id": 1, "head_sha": "e" * 40, "conclusion": "success", "run_attempt": 1,
               "event": "pull_request"}
        receipt = {**CONTEXT, "kind": "qualification", "qualified": True,
                   "pull_request": 9, "head": "e" * 40, "evidence_artifact": {"id": 2}}
        with (patch("release_state.git", return_value=CONTEXT["tree"]),
              patch("release_state.api", side_effect=[[pull], {"workflow_runs": [run]}]) as api_call,
              patch("release_state.artifact", return_value=receipt)):
            self.assertEqual(qualify(CONTEXT["source"])["run"], 1)
        self.assertEqual(api_call.call_args_list[1].args[0],
                         "/actions/workflows/ci.yml/runs?head_sha=" + "e" * 40 + "&per_page=10")

        failed_run = run | {"conclusion": "failure"}
        with (patch("release_state.git", return_value=CONTEXT["tree"]),
              patch("release_state.api", side_effect=[[pull], {"workflow_runs": [failed_run]}]),
              patch("release_state.artifact", return_value=receipt)):
            with self.assertRaisesRegex(RuntimeError, "qualification"):
                qualify(CONTEXT["source"])


class SecretHandlingTests(unittest.TestCase):
    def test_budget_contact_values_are_compared_only_in_memory(self):
        configured = "synthetic.one@example.test, synthetic.two@example.test"
        env = {"JARVIS_BUDGET_CONTACT_EMAILS": configured,
               "RESOURCE_GROUP": "fixture-group", "SUBSCRIPTION_ID": "fixture-subscription"}
        for actual, expected in (
            (["synthetic.one@example.test", "synthetic.two@example.test"], True),
            (["synthetic.changed@example.test"], False),
            ([], False),
        ):
            with (patch.dict(os.environ, env),
                  patch("release_state.subprocess.run",
                        return_value=subprocess.CompletedProcess([], 0, json.dumps(actual), ""))):
                self.assertEqual(budget_contacts_match(), expected)
        for code, output in ((1, configured), (0, "private-not-json"), (0, "{}")):
            with (patch.dict(os.environ, env),
                  patch("release_state.subprocess.run",
                        return_value=subprocess.CompletedProcess([], code, output, ""))):
                with self.assertRaises((RuntimeError, ValueError)):
                    budget_contacts_match()
        with patch.dict(os.environ, env | {"JARVIS_BUDGET_CONTACT_EMAILS": ""}):
            with self.assertRaises(ValueError):
                budget_contacts_match()

    def test_sensitive_input_readback_precedes_infra_reuse_without_persisting_a_hash(self):
        for matches, superseded in ((True, False), (False, False), (False, True)):
            with tempfile.TemporaryDirectory() as folder:
                previous_cwd = os.getcwd()
                os.chdir(folder)
                try:
                    plan = {**CONTEXT, "selected": dict.fromkeys(PARTS, False),
                            "superseded": superseded, "pi_agent": False}
                    Path("release-plan.json").write_text(json.dumps(plan))
                    output = io.StringIO()
                    with (patch.dict(os.environ, ENV | {"GITHUB_OUTPUT": "output"}),
                          patch("release_state.identity", return_value=CONTEXT),
                          patch("release_state.budget_contacts_match", return_value=matches) as read,
                          redirect_stdout(output)):
                        select()
                    saved = json.loads(Path("release-plan.json").read_text())
                    self.assertEqual(saved["selected"], dict.fromkeys(
                        PARTS, not matches and not superseded,
                    ))
                    self.assertEqual(set(saved), set(plan))
                    # A re-proved component can overwrite PI configuration, so PI follows it.
                    self.assertEqual(saved["pi_agent"], not matches and not superseded)
                    self.assertNotIn("example.test", output.getvalue())
                    self.assertEqual(read.call_count, 0 if superseded else 1)
                finally:
                    os.chdir(previous_cwd)

    def test_prepare_never_includes_sensitive_contact_input_in_fingerprints(self):
        with tempfile.TemporaryDirectory() as folder:
            previous_cwd = os.getcwd()
            os.chdir(folder)
            try:
                with (patch.dict(os.environ, ENV | {
                    "GITHUB_OUTPUT": "output", "RELEASE_BUDGET": "synthetic@example.test",
                    "JARVIS_BUDGET_CONTACT_EMAILS": "synthetic@example.test",
                }), patch("release_state.identity", return_value=CONTEXT),
                      patch("release_state.previous_release", return_value=(None, None)),
                      patch("release_state.git") as lookup,
                      patch("release_state.fingerprints", return_value=INPUTS) as fingerprint,
                      patch("release_state.qualify", return_value={"run": 40})):
                    prepare()
                fingerprint.assert_called_once_with(CONTEXT["source"], ENV["RELEASE_CONFIGURATION"])
                lookup.assert_not_called()
                self.assertNotIn("synthetic@example.test", Path("release-plan.json").read_text())
            finally:
                os.chdir(previous_cwd)

    def test_retained_report_is_complete_fixed_and_content_free(self):
        report = smoke()
        report["entries"][0].update({"status": "down", "reason": "private\n::error::secret",
                                     "details": {"token": "never-retain"}, "text": "never-retain"})
        serialized = json.dumps(safe_report(report))
        for value in ("private", "secret", "never-retain", "details"):
            self.assertNotIn(value, serialized)
        self.assertIn("not_reported_or_redacted", serialized)

    def test_cli_invalid_inputs_never_echo_payloads(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "private.json"
            path.write_text("private-user-content")
            result = subprocess.run(
                [os.sys.executable, str(ROOT / ".github/scripts/smoke_reasons.py"),
                 str(path), "--evidence", str(Path(folder) / "safe.json")],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(result.returncode, 2)
            self.assertNotIn("private-user-content", result.stdout + result.stderr)


class ReleaseStateTests(unittest.TestCase):
    def test_mirror_wait_follows_infrastructure_or_an_unaccepted_previous_release(self):
        reused = dict.fromkeys(PARTS, False)
        for selected, prior, expected in (
            ({**reused, "infra": True}, previous() | {"accepted": True}, True),
            (reused, previous() | {"accepted": True}, False),
            (reused, previous(), True),
            (reused, None, True),
        ):
            self.assertEqual(mirror_wait_needed({"selected": selected, "previous": prior}), expected)

    def test_acceptance_failure_does_not_reapply_healthy_exact_inputs(self):
        self.assertEqual(component_selection(INPUTS, previous(), True), dict.fromkeys(PARTS, False))

    def test_missing_failed_mismatched_or_nonancestor_state_reapplies(self):
        self.assertTrue(all(component_selection(INPUTS, None, True).values()))
        self.assertTrue(all(component_selection(INPUTS, previous(), False).values()))

    def test_superseded_receipt_preserves_newer_source_horizon(self):
        prior = previous()
        prior["source"] = "d" * 40
        prior["applied_head"] = "e" * 40
        prior["superseded"] = True
        self.assertFalse(any(component_selection(INPUTS, prior, True).values()))

    def test_supersession_precedes_manual_reuse_and_qualification(self):
        with tempfile.TemporaryDirectory() as folder:
            previous_cwd = os.getcwd()
            os.chdir(folder)
            try:
                with (patch.dict(os.environ, ENV | {"GITHUB_OUTPUT": "output"}),
                      patch("release_state.identity", return_value=CONTEXT),
                      patch("release_state.git", return_value=CONTEXT["source"]),
                      patch("release_state.previous_release",
                            return_value=({"head_sha": "e" * 40},
                                          previous() | {"applied_head": "e" * 40})),
                      patch("release_state.is_ancestor", side_effect=[True, False]),
                      patch("release_state.fingerprints", return_value=INPUTS),
                      patch("release_state.qualify") as qualification):
                    prepare()
                    plan = json.loads(Path("release-plan.json").read_text())
                    self.assertTrue(plan["superseded"])
                    self.assertEqual(plan["applied_head"], "e" * 40)
                    self.assertFalse(any(plan["selected"].values()))
                    qualification.assert_not_called()
            finally:
                os.chdir(previous_cwd)

    def record_fixture(self, selected, results, prior=None, evidence=None, pi_agent=None):
        with tempfile.TemporaryDirectory() as folder:
            previous_cwd = os.getcwd()
            os.chdir(folder)
            try:
                plan = {**CONTEXT, "selected": selected, "inputs": INPUTS, "superseded": False,
                        "applied_head": CONTEXT["source"], "previous": prior,
                        "qualification": {"pull_request": 9, "run": 40}}
                if pi_agent is not None:
                    plan["pi_agent"] = pi_agent
                Path("release-plan.json").write_text(json.dumps(plan))
                if evidence is not None:
                    Path("acceptance-evidence.json").write_text(json.dumps(evidence))
                with (patch.dict(os.environ, ENV | {
                    "RESULTS": json.dumps(results), "VERSIONS": json.dumps(VERSIONS),
                    "APPLY_ATTEMPTS": json.dumps(dict.fromkeys(PARTS, "1")),
                    "AGENT_BACKEND_REVISION": "",
                    "PI_BACKEND_REVISION": "",
                    "PI_APPLY_ATTEMPT": "",
                    "GITHUB_STEP_SUMMARY": "summary",
                }), patch("release_state.identity", return_value=CONTEXT)):
                    code = record()
                return code, json.loads(Path("release-evidence.json").read_text())
            finally:
                os.chdir(previous_cwd)

    def test_applied_and_accepted_are_distinct_and_original_failure_remains(self):
        results = {key: {"result": "success"}
                   for key in ("plan", *PARTS, "smoke", "pi-agent", "acceptance")}
        results["acceptance"]["result"] = "failure"
        code, receipt = self.record_fixture(dict.fromkeys(PARTS, True), results, evidence=smoke())
        self.assertEqual(code, 1)
        self.assertFalse(receipt["accepted"])
        self.assertTrue(all(value["state"] == "applied" for value in receipt["components"].values()))
        self.assertEqual(receipt["checks"]["acceptance"], "failure")
        self.assertFalse(any(component_selection(INPUTS, receipt, True).values()))

    def test_missing_acceptance_evidence_and_failed_or_cancelled_jobs_block(self):
        results = {key: {"result": "success"}
                   for key in ("plan", *PARTS, "smoke", "pi-agent", "acceptance")}
        self.assertEqual(self.record_fixture(dict.fromkeys(PARTS, True), results)[0], 1)
        for key in results:
            for status in ("failure", "cancelled", "skipped"):
                if (key, status) == ("acceptance", "skipped"):
                    continue
                broken = copy.deepcopy(results)
                broken[key]["result"] = status
                self.assertEqual(self.record_fixture(dict.fromkeys(PARTS, True), broken,
                                                     evidence=smoke())[0], 1)

    def test_manual_only_live_acceptance_is_not_run_and_does_not_block_release(self):
        results = {key: {"result": "success"}
                   for key in ("plan", *PARTS, "smoke", "pi-agent")}
        results["acceptance"] = {"result": "skipped"}
        code, receipt = self.record_fixture(dict.fromkeys(PARTS, True), results)
        self.assertEqual(code, 0)
        self.assertTrue(receipt["accepted"])
        self.assertEqual(receipt["checks"]["acceptance"], "skipped")
        self.assertEqual(receipt["acceptance_evidence"], "not run; live acceptance is manual only")
        self.assertNotIn("acceptance", receipt)
        results["smoke"]["result"] = "failure"
        self.assertEqual(self.record_fixture(dict.fromkeys(PARTS, True), results)[0], 1)

    def test_pi_revision_is_the_backend_receipt_after_provisioning(self):
        results = {key: {"result": "success"}
                   for key in ("plan", *PARTS, "smoke", "pi-agent")}
        results["acceptance"] = {"result": "skipped"}
        with tempfile.TemporaryDirectory() as folder:
            previous_cwd = os.getcwd()
            os.chdir(folder)
            try:
                plan = {
                    **CONTEXT, "selected": dict.fromkeys(PARTS, True), "inputs": INPUTS,
                    "superseded": False, "applied_head": CONTEXT["source"],
                    "previous": None, "qualification": {"pull_request": 9, "run": 40},
                }
                Path("release-plan.json").write_text(json.dumps(plan))
                with patch.dict(os.environ, ENV | {
                    "RESULTS": json.dumps(results), "VERSIONS": json.dumps(VERSIONS),
                    "APPLY_ATTEMPTS": json.dumps(dict.fromkeys(PARTS, "1")),
                    "AGENT_BACKEND_REVISION": "ca-backend--agent",
                    "PI_BACKEND_REVISION": "ca-backend--pi",
                    "PI_APPLY_ATTEMPT": "1",
                    "GITHUB_STEP_SUMMARY": "summary",
                }), patch("release_state.identity", return_value=CONTEXT):
                    self.assertEqual(record(), 0)
                receipt = json.loads(Path("release-evidence.json").read_text())
                self.assertEqual(receipt["components"]["backend"]["version"]["revision"], "ca-backend--pi")
                self.assertEqual(receipt["components"]["backend"]["revision_origin"]["job"], "pi-agent")
            finally:
                os.chdir(previous_cwd)

    def test_skipped_pi_agent_is_recorded_and_accepted_only_when_the_plan_skipped_it(self):
        selected = {**dict.fromkeys(PARTS, False), "web": True}
        prior = previous() | {"accepted": True}
        results = {key: {"result": "skipped"} for key in ("infra", "backend", "agent", "pi-agent", "acceptance")}
        results |= {key: {"result": "success"} for key in ("plan", "web", "smoke")}
        code, receipt = self.record_fixture(selected, results, prior, pi_agent=False)
        self.assertEqual(code, 0)
        self.assertTrue(receipt["accepted"])
        self.assertEqual(receipt["checks"]["pi-agent"], "skipped")
        # A planned PI step that did not run, or a plan without the field, is still a failure.
        self.assertEqual(self.record_fixture(selected, results, prior, pi_agent=True)[0], 1)
        self.assertEqual(self.record_fixture(selected, results, prior)[0], 1)

    def test_pi_agent_runs_only_for_its_inputs_or_for_components_that_can_overwrite_it(self):
        none = dict.fromkeys(PARTS, False)
        accepted = previous() | {"accepted": True}
        for selected, prior, compatible, event, changed, expected in (
            ({**none, "web": True}, accepted, True, "push", False, False),
            (none, accepted, True, "push", False, False),
            ({**none, "backend": True}, accepted, True, "push", False, True),
            ({**none, "agent": True}, accepted, True, "push", False, True),
            ({**none, "infra": True}, accepted, True, "push", False, True),
            (none, accepted, True, "workflow_dispatch", False, True),
            (none, previous(), True, "push", False, True),
            (none, None, True, "push", False, True),
            (none, accepted, False, "push", False, True),
            (none, accepted, True, "push", True, True),
        ):
            with patch("release_state.pi_agent_inputs_changed", return_value=changed):
                self.assertEqual(
                    pi_agent_needed(selected, prior, compatible, "a" * 40, "b" * 40, event), expected,
                )

    def test_pi_agent_inputs_are_its_own_files_and_its_job_definition(self):
        def workflow(pi, other="x"):
            return f"name: Deploy\njobs:\n  pi-agent:\n    run: {pi}\n  smoke:\n    run: {other}\n"
        def changed(files, base=workflow("a"), head=workflow("a")):
            def fake(*args):
                if args[0] == "diff":
                    return "\n".join(files)
                return base if args[1].startswith("base:") else head
            with patch("pipeline_impact.git", side_effect=fake):
                return pi_agent_inputs_changed("base", "head")
        self.assertTrue(changed(["agents/pi/skills/jarvis-watches/SKILL.md"]))
        self.assertTrue(changed([".github/scripts/provision_pi_agent.py"]))
        self.assertFalse(changed(["apps/backend/src/index.ts", "apps/web/src/app.tsx"]))
        deploy = ".github/workflows/deploy.yml"
        self.assertFalse(changed([deploy], workflow("a", "x"), workflow("a", "y")))
        self.assertTrue(changed([deploy], workflow("a"), workflow("b")))

    def test_known_or_unknown_functional_failure_cannot_become_accepted(self):
        results = {key: {"result": "success"}
                   for key in ("plan", *PARTS, "smoke", "pi-agent", "acceptance")}
        for status in ("down", "degraded", "unknown"):
            report = smoke()
            next(entry for entry in report["entries"]
                 if entry["id"] == "chat_plain_approval")["status"] = status
            self.assertFalse(report_ok(report))
            self.assertEqual(self.record_fixture(dict.fromkeys(PARTS, True), results,
                                                 evidence=report)[0], 1)


class DeployTriggerTests(unittest.TestCase):
    """Deploy starts only for production inputs; a forgotten production folder fails here."""

    @staticmethod
    def trigger_paths():
        deploy = (ROOT / ".github/workflows/deploy.yml").read_text(encoding="utf-8")
        block = re.search(r"^  push:\n(?:    .*\n)*?    paths:\n((?:      .*\n)+)", deploy, re.M)
        return [line.strip()[2:].strip().strip("'") for line in block.group(1).splitlines()
                if line.strip().startswith("- ")]

    @staticmethod
    def pattern(glob):
        out = ""
        index = 0
        while index < len(glob):
            if glob.startswith("**", index):
                out += ".*"
                index += 2
            elif glob[index] == "*":
                out += "[^/]*"
                index += 1
            else:
                out += re.escape(glob[index])
                index += 1
        return re.compile(out + r"\Z")

    def triggers(self, path):
        # GitHub evaluates the list in order: a pattern adds a path, a "!" pattern removes it.
        matched = False
        for glob in self.trigger_paths():
            negated = glob.startswith("!")
            if self.pattern(glob.lstrip("!")).match(path):
                matched = not negated
        return matched

    def copied_sources(self, dockerfile, context):
        sources = []
        for line in (ROOT / dockerfile).read_text(encoding="utf-8").splitlines():
            words = line.split()
            if not words or words[0] != "COPY" or any(word.startswith("--from=") for word in words):
                continue
            sources += [(context + word).replace("*", "x") for word in words[1:-1]]
        return sources

    def test_every_folder_a_production_image_copies_starts_deploy(self):
        images = (("apps/backend/Dockerfile", ""), ("apps/vault-mirror/Dockerfile", ""),
                  ("agents/jarvis/Dockerfile", "agents/jarvis/"))
        for dockerfile, context in images:
            sources = self.copied_sources(dockerfile, context)
            self.assertTrue(sources, dockerfile)
            for source in sources:
                path = source.rstrip("/")
                # A directory source stands for any file a future change adds under it.
                probe = path + "/new-file.ts" if (ROOT / path).is_dir() else path
                self.assertTrue(self.triggers(probe),
                                f"{dockerfile} copies {source}, which is missing from Deploy's paths")

    def test_scripts_deploy_runs_start_deploy(self):
        scripts = ROOT / ".github/scripts"
        pending = set(re.findall(r"\.github/scripts/([A-Za-z_]+\.(?:py|sh))",
                                 (ROOT / ".github/workflows/deploy.yml").read_text(encoding="utf-8")))
        seen = set()
        while pending:
            name = pending.pop()
            seen.add(name)
            text = (scripts / name).read_text(encoding="utf-8")
            found = set(re.findall(r"\b([a-z_]+\.(?:py|sh))\b", text))
            found |= {f"{module}.py" for module in re.findall(r"^\s*(?:from|import) ([a-z_]+)", text, re.M)}
            pending |= {item for item in found if (scripts / item).is_file()} - seen
        self.assertGreater(len(seen), 10)
        for name in sorted(seen):
            self.assertTrue(self.triggers(f".github/scripts/{name}"), f"{name} is not in Deploy's paths")

    def test_non_production_changes_and_documentation_do_not_start_deploy(self):
        for path in ("apps/ios/Jarvis/App.swift", "apps/windows/src/main.ts", "runner/src/index.ts",
                     ".agents/skills/jarvis-design/SKILL.md", "docs/architecture.md", "PLAN.md",
                     "apps/backend/src/README.md", "agents/jarvis/README.md",
                     ".github/workflows/ios-ci.yml", ".github/workflows/ci.yml",
                     ".github/scripts/ios_design_guard.py", ".github/scripts/plan_status.py"):
            self.assertFalse(self.triggers(path), path)
        for path in ("docs/features.md", "agents/pi/instructions.md", "agents/pi/skills/jarvis-brain/SKILL.md",
                     "agents/pi/skills/jarvis-watches/SKILL.md",
                     "infra/main.bicep", "apps/web/src/main.tsx", ".github/workflows/deploy.yml"):
            self.assertTrue(self.triggers(path), path)

    def test_only_the_variables_deploy_uses_reach_the_log_or_the_fingerprint(self):
        deploy = (ROOT / ".github/workflows/deploy.yml").read_text(encoding="utf-8")
        self.assertNotIn("toJSON(vars)", deploy)
        header = deploy[:deploy.index("\njobs:\n")]
        self.assertNotIn("vars.", header.split("\nenv:\n", 1)[1])
        used = set(re.findall(r"vars\.([A-Z0-9_]+)", deploy))
        configuration = re.search(r"RELEASE_CONFIGURATION: >-\n(.*?)\n        run:", deploy, re.S).group(1)
        self.assertEqual(used, set(re.findall(r"toJSON\(vars\.([A-Z0-9_]+)\)", configuration)))

    def test_every_path_that_feeds_a_production_part_starts_deploy(self):
        tracked = subprocess.run(["git", "ls-files"], cwd=ROOT, check=True, capture_output=True,
                                 text=True).stdout.splitlines()
        feeds = [path for path in tracked if deploy_parts(path)]
        self.assertGreater(len(feeds), 100)
        for path in feeds:
            self.assertTrue(self.triggers(path), f"{path} feeds {sorted(deploy_parts(path))} but is not in Deploy's paths")


class DeployWorkflowTests(unittest.TestCase):
    def test_workflow_keeps_main_only_oidc_and_exact_qualification_before_azure(self):
        deploy = (ROOT / ".github/workflows/deploy.yml").read_text()
        self.assertIn("if: github.ref == 'refs/heads/main'", deploy)
        self.assertIn("release_state.py plan", deploy)
        self.assertIn("github.event_name == 'workflow_dispatch' && inputs.live_acceptance == true", deploy)
        self.assertNotIn('cat "$response"', deploy)
        self.assertNotIn("RELEASE_BUDGET:", deploy)
        self.assertIn("needs: [plan, infra, backend, web, agent, smoke, pi-agent, acceptance]", deploy)
        self.assertIn("Verify the latest scheduled Vault Mirror execution", deploy)
        self.assertIn("--wait-seconds 1200", deploy)
        qualification = deploy.index("run: python .github/scripts/release_state.py plan")
        readback = deploy.index("name: Authenticate only after exact qualification")
        selected = deploy.index("run: python .github/scripts/release_state.py select")
        self.assertLess(qualification, readback)
        self.assertLess(readback, selected)
        pi_start = deploy.index("  pi-agent:")
        smoke_start = deploy.index("  smoke:")
        pi_block = deploy[pi_start:deploy.index("  acceptance:")]
        self.assertIn("needs: [plan, infra, backend, agent]", pi_block)
        smoke_block = deploy[smoke_start:deploy.index("  managed-chat-comparison:")]
        self.assertIn("needs: [plan, infra, backend, web, agent, pi-agent]", smoke_block)
        self.assertIn("Wait for the exact PI-configured backend revision", pi_block)
        self.assertIn("needs.pi-agent.outputs.backend-revision", deploy)
        self.assertNotIn("if: ${{ inputs.measure_pi == true }}\n        run: |\n          for _ in $(seq 1 20);", deploy)

    def test_each_plan_output_is_one_expression_of_its_own_step_output(self):
        deploy = (ROOT / ".github/workflows/deploy.yml").read_text()
        block = deploy[deploy.index("    outputs:\n      infra:"):deploy.index("    steps:", deploy.index("    outputs:\n      infra:"))]
        outputs = re.findall(r"^      ([a-z_]+): (.*)$", block, re.M)
        self.assertIn("superseded", dict(outputs))
        for name, value in outputs:
            self.assertRegex(value, rf"^\$\{{\{{ (steps\.plan\.outputs\.{name}|github\.run_attempt) \}}\}}$", name)

    def test_enabled_vault_mirror_cannot_silently_fall_back(self):
        script = (ROOT / ".github/scripts/deploy_bicep.sh").read_text()
        self.assertIn("vault_mirror_required_failure", script)
        self.assertNotIn("keeping the mirror disabled", script)
        self.assertNotIn("skipping the image build", script)

    def test_bicep_preserves_pi_configuration_and_secure_secrets(self):
        script = (ROOT / ".github/scripts/deploy_bicep.sh").read_text()
        bicep = (ROOT / "infra/main.bicep").read_text()
        self.assertIn("umask 077", script)
        self.assertIn("pi_backend_configuration.py", script)
        self.assertIn("--show-values", script)
        self.assertIn("piAgentConfiguration", bicep)
        self.assertIn("@secure()", bicep)
        self.assertIn("JARVIS_PI_MCP_SECRET", bicep)
        self.assertIn("JARVIS_PI_AZURE_MCP_URL", bicep)

    def test_bicep_carries_the_opt_in_live_pair_from_the_running_app_without_enabling_it(self):
        script = (ROOT / ".github/scripts/deploy_bicep.sh").read_text()
        bicep = (ROOT / "infra/main.bicep").read_text()
        for name in ("JARVIS_LIVE_TRIAL_DEPLOYMENT", "JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT"):
            self.assertIn(f"name=='{name}'", script)
            self.assertIn(f"name: '{name}'", bicep)
        self.assertIn("live_trial_configuration.py", script)
        self.assertIn('liveTrialConfiguration="$live_trial_configuration"', script)
        self.assertIn("param liveTrialConfiguration object = {}", bicep)
        self.assertIn("liveTrialConfigured ? [", bicep)
        self.assertIn(".github/scripts/live_trial_configuration.py", (ROOT / ".github/workflows/deploy.yml").read_text())

    def test_bicep_omits_obsolete_62_deployments_and_keeps_serialized_chain(self):
        bicep = (ROOT / "infra/main.bicep").read_text()
        self.assertNotIn("gpt-6.2-astra", bicep)
        self.assertNotIn("gpt-6.2-sol", bicep)
        self.assertNotIn("gpt62AstraDeployment", bicep)
        self.assertNotIn("gpt62SolDeployment", bicep)
        self.assertNotIn("gpt-live-1", bicep)
        self.assertNotIn("gpt-6.3-astra-2026-12-11", bicep)
        deployments = re.findall(
            r"resource\s+(\w+)\s+'Microsoft\.CognitiveServices/accounts/deployments@2024-10-01'\s*=\s*\{(.*?)\n\}",
            bicep,
            re.S,
        )
        names = [res_name for res_name, _ in deployments]
        self.assertEqual(
            names,
            [
                "gptRealtime21Deployment",
                "maiTranscribe2StreamingDeployment",
                "memoryEmbeddingDeployment",
                "memoryEmbeddingLargeDeployment",
                "gpt6LunaVisionDeployment",
                "gpt61TerraChatDeployment",
                "decision1Deployment",
                "decision11Deployment",
            ],
        )
        blocks = dict(deployments)
        self.assertRegex(blocks["maiTranscribe2StreamingDeployment"], r"capacity:\s*10\b")
        self.assertRegex(blocks["gpt61TerraChatDeployment"], r"dependsOn:\s*\[\s*gpt6LunaVisionDeployment\s*\]")


if __name__ == "__main__":
    unittest.main()
