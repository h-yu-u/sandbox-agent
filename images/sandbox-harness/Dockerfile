# syntax=docker/dockerfile:1.7
#
# Derived sandbox image with coding harnesses (Claude Code, Codex, OpenCode)
# preinstalled and auto-configured to call an external Magpie gateway
# (default: http://host.docker.internal:3425, keeping real API keys outside).
#
# Build from the repository root after `make image`:
#   make harness-image
#   make harness-image BUILD_FLAGS="--build-arg NPM_REGISTRY=https://registry.npmmirror.com"

ARG BASE_IMAGE=sandbox-agent/sandbox:dev
FROM ${BASE_IMAGE}

ARG NPM_REGISTRY=
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
ARG OPENCODE_VERSION=latest

ENV MAGPIE_URL=http://host.docker.internal:3425 \
    MAGPIE_API_KEY=magpie \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1

RUN --mount=type=secret,id=build_ca,required=false,mode=0444 \
    . /usr/local/lib/build-net.sh && \
    npm install -g ${NPM_REGISTRY:+--registry="$NPM_REGISTRY"} \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@openai/codex@${CODEX_VERSION}" \
      "opencode-ai@${OPENCODE_VERSION}" && \
    npm cache clean --force && \
    claude --version && codex --version && opencode --version && \
    build_net_cleanup

COPY images/sandbox-harness/rootfs/ /
RUN chmod +x /usr/local/bin/sync-magpie-config /usr/local/bin/harness-entrypoint.sh /usr/local/bin/qa-browser /usr/local/bin/agent-say && \
    mkdir -p /home/agent/.claude /home/agent/.codex /home/agent/.config/opencode && \
    ln -sf /etc/sandbox-harness/qa-sop.md /home/agent/.claude/CLAUDE.md && \
    ln -sf /etc/sandbox-harness/qa-sop.md /home/agent/.codex/AGENTS.md && \
    ln -sf /etc/sandbox-harness/qa-sop.md /home/agent/.config/opencode/AGENTS.md && \
    chown -R agent:agent /home/agent/.claude /home/agent/.codex /home/agent/.config

ENTRYPOINT ["/usr/local/bin/harness-entrypoint.sh"]
