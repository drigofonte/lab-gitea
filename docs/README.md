# Docs

A local lab that reproduces the App Factory flow (provision a repo, Argo CD creates
namespaces, pushes build and deploy to UAT, promotion to prod) with Gitea in place of
Azure DevOps, on kind.

Status on 2026-12-17: planned, nothing built yet.

| File | What it is |
|---|---|
| [01-context-and-requirements.md](01-context-and-requirements.md) | Why the lab exists, the agreed requirements, what is out of scope, the machine it runs on. |
| [02-design.md](02-design.md) | The specification: flow, names and addresses, Gitea layout, template repo and pipeline, shared chart, Argo CD, the microservice, the runner, repo layout. |
| [03-decisions.md](03-decisions.md) | Each decision with its reason and what it becomes on OpenShift, and eleven challenges to the setup as briefed. |
| [04-build-plan.md](04-build-plan.md) | The phased plan for the building agent, starting with the facts to prove first, with a "done when" check per phase. |
| [05-open-questions.md](05-open-questions.md) | Questions for Rodrigo, each with the default the lab uses if unanswered. |

Written during the build: `06-build-log.md` (what was verified and what changed) and
`07-carry-back.md` (what to take back to the product).

To build the lab, give the agent this prompt:

> Build the lab described in `docs/`. Read `docs/01` to `docs/05`, then follow
> `docs/04-build-plan.md` phase by phase, obeying its rules for the builder.
