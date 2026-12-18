# Lab entry points. `make up` builds everything from nothing; `make demo` proves it works.
SHELL := /bin/bash
include versions.env
K := kubectl --context $(KCTX)

.PHONY: up down cluster gitea seed chart-release chart-promote runner argocd app-factory demo e2e test test-platform status open help

help: ## Show this help
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-12s %s\n", $$1, $$2}'

up: cluster gitea seed chart-release runner argocd app-factory status ## Create the whole lab (idempotent)

down: ## Delete the lab cluster (only lab-gitea)
	kind delete cluster --name $(CLUSTER)

cluster: ## kind cluster and the single-URL networking
	@kind get clusters | grep -qx $(CLUSTER) || kind create cluster --config cluster/kind-config.yaml --wait 120s
	@$(K) create namespace services --dry-run=client -o yaml | $(K) apply -f - >/dev/null

gitea: ## Gitea in namespace services
	@./platform/gitea/install.sh
	@./cluster/network.sh

seed: ## Orgs, bots, tokens, the charts, pipelines and template repos, webhooks
	@./bootstrap/seed.sh

chart-release: ## Tag the charts' current main as v<version> (what prod can be pinned to)
	@./bootstrap/chart-release.sh

chart-promote: ## Move prod to the released charts version in Chart.yaml
	@./bootstrap/chart-promote.sh

runner: ## CI job image and the Gitea runner (namespace ci)
	@./platform/runner/install.sh

argocd: ## Argo CD, project and ApplicationSet
	@./platform/argocd/install.sh

app-factory: ## Build and deploy the provisioning service
	@./services/app-factory/deploy/install.sh

test: ## Unit tests of app-factory
	cd services/app-factory && npm ci --silent && npm test

demo: ## End-to-end test of the whole flow; leaves its app in place to look at
	@source test/lab-env.sh && E2E_KEEP=1 ./test/e2e.sh

e2e: ## The same test as CI would run it: removes its app, writes .lab/e2e-junit.xml
	@source test/lab-env.sh && E2E_JUNIT=.lab/e2e-junit.xml ./test/e2e.sh

test-platform: ## Lab-only tests that disturb the platform: lost webhooks, chart pinning
	@./test/platform/self-heal.sh
	@./test/platform/chart-pinning.sh

status: ## URLs, credentials and what is running
	@./bootstrap/status.sh

open: ## Open an app in the browser: make open APP=app-xxxxxx ENV=uat
	@test -n "$(APP)" || { echo "usage: make open APP=app-xxxxxx ENV=uat|prd"; exit 1; }
	@echo "http://localhost:8088 -> $(APP)-$(or $(ENV),uat)  (Ctrl-C to stop)"; \
	( sleep 1; open http://localhost:8088 ) & \
	$(K) -n $(APP)-$(or $(ENV),uat) port-forward svc/app 8088:80
