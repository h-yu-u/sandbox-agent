IMAGE ?= sandbox-agent/sandbox:dev
# Extra flags for `docker build`, e.g. --build-arg INSTALL_CODE_SERVER=false
BUILD_FLAGS ?=

.PHONY: build test vet image run-sandbox run-manager smoke clean

build: ## Build sandboxd and sandbox-manager into ./bin
	CGO_ENABLED=0 go build -trimpath -o bin/ ./cmd/...

test: ## Unit tests
	go test ./...

vet:
	go vet ./...
	@test -z "$$(gofmt -l cmd internal)" || (gofmt -l cmd internal; exit 1)

image: ## Build the all-in-one sandbox image
	docker build $(BUILD_FLAGS) -f images/sandbox/Dockerfile -t $(IMAGE) .

run-sandbox: ## Run one sandbox directly (no manager) on 127.0.0.1:49983, token "dev"
	docker run --rm -it --name sandbox-dev --shm-size=1g -e SANDBOXD_TOKEN=dev \
		-p 127.0.0.1:49983:49983 $(IMAGE)

run-manager: build ## Run the manager on 127.0.0.1:8080 (gVisor runtime)
	MANAGER_API_KEY=$${MANAGER_API_KEY:-dev} ./bin/sandbox-manager --image $(IMAGE)

smoke: ## Smoke test a running sandbox (SANDBOX_URL, SANDBOX_TOKEN)
	SANDBOX_URL=$${SANDBOX_URL:-http://127.0.0.1:49983} SANDBOX_TOKEN=$${SANDBOX_TOKEN:-dev} scripts/smoke-test.sh

clean:
	rm -rf bin
