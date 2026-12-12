# syntax=docker/dockerfile:1.7
#
# All-in-one agent sandbox image: sandboxd + Chromium (Xvfb, CDP) + noVNC
# + optional code-server, on Ubuntu 24.04 with Node.js and Python.
#
# Build from the repository root:
#   docker build -f images/sandbox/Dockerfile -t sandbox-agent/sandbox:dev .

ARG PLAYWRIGHT_VERSION=1.66.0

# ---- sandboxd ----
FROM golang:1.25 AS sandboxd
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/sandboxd ./cmd/sandboxd

# ---- Chromium (Playwright's build: pinned, headful, has CDP) ----
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble AS browser
RUN mkdir -p /out && cp -a /ms-playwright/chromium-*/chrome-linux64 /out/chromium

# ---- runtime ----
FROM ubuntu:24.04

ARG NODE_MAJOR=24
ARG PNPM_VERSION=12.29.0
ARG UV_VERSION=0.13.15
ARG INSTALL_CODE_SERVER=true
ARG CODE_SERVER_VERSION=4.150.0
ARG TARGETARCH=amd64

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC \
    DISPLAY=:99

# build-net.sh is a no-op unless a "build_ca" secret is passed (builds behind
# a TLS-intercepting proxy); see "在 TLS 代理后构建" in README.md.
COPY images/sandbox/build-net.sh /usr/local/lib/build-net.sh

RUN --mount=type=secret,id=build_ca,required=false,mode=0444 \
    . /usr/local/lib/build-net.sh && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      ca-certificates curl wget gnupg git openssh-client sudo locales tzdata \
      build-essential pkg-config python3 python3-pip python3-venv python-is-python3 \
      jq ripgrep less nano vim-tiny unzip zip xz-utils procps lsof iproute2 net-tools \
      supervisor xvfb x11vnc novnc websockify openbox x11-utils xdotool \
      fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
      libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
      libpango-1.0-0 libcairo2 libasound2t64 libatspi2.0-0t64 libxshmfence1 \
      libgtk-3-0t64 libx11-xcb1 libxss1 libdbus-1-3 xdg-utils && \
    build_net_cleanup && \
    rm -rf /var/lib/apt/lists/*

# Node.js LTS from nodejs.org (verified against SHASUMS256), pnpm, uv.
RUN --mount=type=secret,id=build_ca,required=false,mode=0444 \
    . /usr/local/lib/build-net.sh && \
    arch=$([ "$TARGETARCH" = "arm64" ] && echo arm64 || echo x64) && \
    base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x" && \
    file=$(curl -fsSL "$base/SHASUMS256.txt" | awk -v a="linux-$arch.tar.xz" '$2 ~ a"$" {print $2}') && \
    curl -fsSLO "$base/$file" && \
    curl -fsSL "$base/SHASUMS256.txt" | grep " $file\$" | sha256sum -c - && \
    tar -xJf "$file" -C /usr/local --strip-components=1 --no-same-owner && rm "$file" && \
    npm install -g "pnpm@${PNPM_VERSION}" && npm cache clean --force && \
    pip install --no-cache-dir --break-system-packages "uv==${UV_VERSION}" && \
    build_net_cleanup

# Optional web IDE.
RUN --mount=type=secret,id=build_ca,required=false,mode=0444 \
    if [ "$INSTALL_CODE_SERVER" = "true" ]; then \
      . /usr/local/lib/build-net.sh && \
      curl -fsSL -o /tmp/cs.deb "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server_${CODE_SERVER_VERSION}_${TARGETARCH}.deb" && \
      dpkg -i /tmp/cs.deb && rm /tmp/cs.deb && build_net_cleanup ; \
    fi

COPY --from=browser /out/chromium /opt/chromium
RUN ln -s /opt/chromium/chrome /usr/local/bin/chromium && chromium --version

# Unprivileged user the agent works as (uid 1000), with passwordless sudo
# so it can apt-get install. The container runtime (gVisor) is the boundary.
RUN userdel -r ubuntu 2>/dev/null || true && \
    useradd -m -u 1000 -s /bin/bash agent && \
    echo "agent ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/agent && chmod 0440 /etc/sudoers.d/agent && \
    mkdir -p /workspace && chown agent:agent /workspace

COPY images/sandbox/rootfs/ /
COPY --from=sandboxd /out/sandboxd /usr/local/bin/sandboxd
RUN chmod +x /usr/local/bin/*.sh

WORKDIR /workspace
EXPOSE 49983
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s CMD curl -fsS http://127.0.0.1:49983/health || exit 1
ENTRYPOINT ["/usr/local/bin/sandbox-entrypoint.sh"]
