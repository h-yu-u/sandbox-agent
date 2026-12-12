# syntax=docker/dockerfile:1.7
# One image with every server binary: controlplane, gateway, sandbox-manager, sandbox-mcp, egress-proxy.
FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY pkg ./pkg
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ ./cmd/controlplane ./cmd/gateway ./cmd/sandbox-manager ./cmd/sandbox-mcp ./cmd/egress-proxy

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/ /usr/local/bin/
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/controlplane"]
