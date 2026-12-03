"""Canary stand-in for the retired EddRefinementWorkflow.

The promptfoo-based evaluation harness this workflow depends on has been
replaced by the standalone prompt-eval evaluator (tools/prompt-eval). The
workflow in .workflow has not been migrated yet, so the module registers this
canary under the same workflow type name: any attempt to start a run fails
immediately with EddRefinementDeprecatedError instead of silently executing
against a defunct harness.
"""

from cadence import workflow


class EddRefinementDeprecatedError(RuntimeError):
    """Raised when the retired EddRefinementWorkflow is started."""


DEPRECATION_MESSAGE = (
    "EddRefinementWorkflow is non-functional: it depends on the retired "
    "promptfoo-based evaluation harness and has not been updated for the "
    "standalone prompt-eval evaluator (tools/prompt-eval). "
    "See vault/services/prompt-eval.md. Migrate or retire this workflow "
    "before attempting another run."
)


class EddRefinementWorkflow:
    @workflow.run
    async def run(self, input_document_path: str, workflow_id: str = "") -> None:
        raise EddRefinementDeprecatedError(DEPRECATION_MESSAGE)
