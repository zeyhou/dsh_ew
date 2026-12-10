"""Experiment storage used by the OFDM engine in a process with no radio or MCP service.

Adapted from gr-autopilot's tools/service.py, GPL-3.0-or-later.
"""

from gr_autopilot.ledger.manager import ExperimentError, ExperimentManager


class ToolError(Exception):
    """An actionable engine failure with a stable code."""

    def __init__(self, code, message):
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message


class AutopilotService:
    """Provide the experiment lifecycle inherited by the sample-level OFDM engine."""

    def __init__(self, *, backend, runs_dir, experiment, experiment_backend):
        self.backend = backend
        self.manager = ExperimentManager(runs_dir)
        self.experiment_backend = experiment_backend
        self.ledger = None
        self._reset_session("initialized")
        if experiment is not None:
            self.switch_experiment(experiment)

    @property
    def experiment_dir(self):
        return self.ledger.path.parent if self.ledger is not None else None

    @property
    def artifacts_dir(self):
        return self.experiment_dir / "flowgraphs"

    @property
    def snapshot_path(self):
        return self.experiment_dir / "telemetry.json"

    def _require_experiment(self):
        if self.ledger is None:
            raise ToolError("no_experiment", "Create or reopen an OFDM experiment first.")

    def current_experiment(self):
        if self.ledger is None:
            return {"selected": False}
        info = self.manager.info(self.experiment_dir.name)
        if info is None:
            raise ToolError("experiment_identity_unavailable", "The experiment metadata could not be read.")
        return {"selected": True, **info.to_dict()}

    def _reset_session(self, reason):
        self._spec = None
        self._last_result = self._last_metrics = self._last_diagnosis = None
        return {"reason": reason}

    def _adopt(self, ledger, info, action):
        if self.ledger is not None:
            self.ledger.store.close()
        self.ledger = ledger
        self._reset_session(action)
        return {"ok": True, "action": action, "experiment": info.to_dict()}

    def start_experiment(self, name, goal=""):
        try:
            ledger, info = self.manager.create(name, goal=goal, backend=self.experiment_backend)
        except ExperimentError as error:
            raise ToolError("experiment_creation_failed", str(error)) from error
        return self._adopt(ledger, info, "started")

    def switch_experiment(self, name):
        try:
            ledger, info = self.manager.open(name, backend=self.experiment_backend)
        except ExperimentError as error:
            raise ToolError("unknown_experiment", str(error)) from error
        return self._adopt(ledger, info, "switched")

    def _run_outcome(self):
        rows = self.ledger.read()
        graded = [row for row in rows if "BER" in row["metrics"]]
        return {"iterations": len(rows), "graded_trials": len(graded)}

    def finish_experiment(self, summary=""):
        self._require_experiment()
        ended_at = self.ledger.finish()
        return {"ok": True, "action": "finished" if ended_at else "already_finished",
                "ended_at": ended_at, **self._run_outcome(), "experiment": self.current_experiment()}
