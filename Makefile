IMAGE ?= sandbox-agent/sandbox:dev
HARNESS_IMAGE ?= sandbox-agent/sandbox-harness:dev
# Extra flags for `docker build`, e.g. --build-arg INSTALL_CODE_SERVER=false
BUILD_FLAGS ?=

.PHONY: build test vet image harness-image server-image run-sandbox run-manager smoke up down sdk e2e-sdk clean

build: ## Build sandboxd and sandbox-manager into ./bin
	CGO_ENABLED=0 go build -trimpath -o bin/ ./cmd/...

test: ## Unit tests
	go test ./...

vet:
	go vet ./...
	@test -z "$$(gofmt -l cmd internal pkg)" || (gofmt -l cmd internal pkg; exit 1)

image: ## Build the all-in-one sandbox image
	docker build $(BUILD_FLAGS) -f images/sandbox/Dockerfile -t $(IMAGE) .

harness-image: ## Build the derived sandbox image with Claude Code, Codex and OpenCode
	docker build $(BUILD_FLAGS) --build-arg BASE_IMAGE=$(IMAGE) -f images/sandbox-harness/Dockerfile -t $(HARNESS_IMAGE) .

server-image: ## Build the image with controlplane, gateway and sandbox-manager
	docker build $(BUILD_FLAGS) -f images/server/Dockerfile -t sandbox-agent/server:dev .

up: ## Start the full platform with docker compose (see deploy/)
	docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d

down:
	docker compose -f deploy/docker-compose.yml --env-file deploy/.env down

run-sandbox: ## Run one sandbox directly (no manager) on 127.0.0.1:49983, token "dev"
	docker run --rm -it --name sandbox-dev --shm-size=1g -e SANDBOXD_TOKEN=dev \
		-p 127.0.0.1:49983:49983 $(IMAGE)

run-manager: build ## Run the manager on 127.0.0.1:8080 (gVisor runtime)
	MANAGER_API_KEY=$${MANAGER_API_KEY:-dev} ./bin/sandbox-manager --image $(IMAGE)

smoke: ## Smoke test a running sandbox (SANDBOX_URL, SANDBOX_TOKEN)
	SANDBOX_URL=$${SANDBOX_URL:-http://127.0.0.1:49983} SANDBOX_TOKEN=$${SANDBOX_TOKEN:-dev} scripts/smoke-test.sh

sdk: ## Build the TypeScript SDK
	cd sdk/typescript && npm ci && npm run build

e2e-sdk: ## Go/MCP, TypeScript and Python SDK tests against a running platform (ADMIN_API_KEY)
	scripts/e2e-sdk.sh

clean:
	rm -rf bin
