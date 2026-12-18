# Docs

A local lab that reproduces the App Factory flow (provision a repo, Argo CD creates
namespaces, pushes build and deploy to UAT, promotion to prod) with Gitea in place of
Azure DevOps, on kind.

Status on 2026-12-18: built, extended and tested. `make up && make demo` passes starting from no cluster.

**Start with [00-handoff.md](00-handoff.md).** It summarises the ideas, decisions,
hard-won findings and limits in one file that stands on its own, and says which of the
other files to trust when they disagree.

| File | What it is |
|---|---|
| [00-handoff.md](00-handoff.md) | The entry point for anyone, person or LLM, taking these ideas to another repo. |
| [01-context-and-requirements.md](01-context-and-requirements.md) | Why the lab exists, the agreed requirements, what is out of scope, the machine it runs on. |
| [02-design.md](02-design.md) | The specification of the lab as it is now: flow, names and addresses, Gitea layout, template repo and pipeline, charts, Argo CD, the microservice, the runner, repo layout. |
| [03-decisions.md](03-decisions.md) | Seventeen decisions, each with its reason and what it becomes in the product, and twelve challenges to the setup. |
| [04-build-plan.md](04-build-plan.md) | The phased plan for the building agent, starting with the facts to prove first, with a "done when" check per phase. |
| [05-open-questions.md](05-open-questions.md) | Questions for Rodrigo, each with the default the lab uses if unanswered. |
| [06-build-log.md](06-build-log.md) | What was verified, what differed from the plan, and what was not tested. Two rounds; the later one holds. |
| [07-carry-back.md](07-carry-back.md) | Measured timings, findings for the product, lab shortcuts and their replacements. |
| [08-e2e-in-ado.md](08-e2e-in-ado.md) | Evaluation of the end-to-end test for use from an Azure DevOps pipeline. |

`04-build-plan.md` is the plan as written before the build and is kept as a record;
it describes file names and steps that have since changed.
