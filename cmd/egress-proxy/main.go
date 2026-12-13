// Command egress-proxy is the only way out of the sandbox network. See
// internal/egress and docs/security.md.
//
//	EGRESS_SECRET        shared with the nodes (default: INTERNAL_SECRET)
//	CONTROLPLANE_URL     fetch per-sandbox policies (platform mode), or
//	EGRESS_ALLOW         one comma-separated allowlist for all sandboxes
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/egress"
	"github.com/h-yu-u/sandbox-agent/internal/metrics"
)

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func list(s string) []string {
	var out []string
	for _, x := range strings.Split(s, ",") {
		if x = strings.TrimSpace(x); x != "" {
			out = append(out, x)
		}
	}
	return out
}

func main() {
	addr := flag.String("addr", env("EGRESS_ADDR", ":3128"), "listen address")
	cpURL := flag.String("controlplane-url", os.Getenv("CONTROLPLANE_URL"), "control plane URL for per-sandbox policies")
	allow := flag.String("allow", env("EGRESS_ALLOW", "*"), "static allowlist when no control plane is set")
	ports := flag.String("ports", env("EGRESS_PORTS", "80,443"), "destination ports sandboxes may use")
	allowNets := flag.String("allow-nets", os.Getenv("EGRESS_ALLOW_NETS"), "private CIDRs sandboxes may still reach (normally empty)")
	ratePS := flag.Float64("rate", 20, "new connections/requests per second per sandbox")
	burst := flag.Int("burst", 100, "rate limit burst")
	metricsAddr := flag.String("metrics-addr", env("METRICS_ADDR", ""), "serve Prometheus /metrics on this address (empty: off); keep it off public interfaces")
	flag.Parse()

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	secret := env("EGRESS_SECRET", os.Getenv("INTERNAL_SECRET"))
	if len(secret) < 16 {
		log.Error("EGRESS_SECRET or INTERNAL_SECRET (>= 16 bytes) is required")
		os.Exit(1)
	}
	cfg := egress.Config{Secret: []byte(secret), RatePerSec: *ratePS, Burst: *burst, Log: log}
	if *cpURL != "" {
		cfg.Policies = &egress.RemotePolicy{BaseURL: *cpURL, Secret: os.Getenv("INTERNAL_SECRET")}
	} else {
		cfg.Policies = egress.StaticPolicy{P: egress.Policy{Allow: list(*allow)}}
	}
	for _, p := range list(*ports) {
		n, err := strconv.Atoi(p)
		if err != nil {
			log.Error("bad port", "port", p)
			os.Exit(1)
		}
		cfg.AllowedPorts = append(cfg.AllowedPorts, n)
	}
	for _, c := range list(*allowNets) {
		_, n, err := net.ParseCIDR(c)
		if err != nil {
			log.Error("bad CIDR", "cidr", c)
			os.Exit(1)
		}
		cfg.AllowNets = append(cfg.AllowNets, n)
	}
	if *cpURL != "" {
		cfg.Audit = auditTo(*cpURL, os.Getenv("INTERNAL_SECRET"), log)
	}

	srv := &http.Server{Addr: *addr, Handler: egress.New(cfg), ReadHeaderTimeout: 30 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	metrics.Serve(ctx, *metricsAddr, log)
	defer stop()
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	mode := "static allowlist"
	if *cpURL != "" {
		mode = "policies from " + *cpURL
	}
	log.Info("egress proxy listening", "addr", *addr, "mode", mode)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Error("serve", "err", err)
		os.Exit(1)
	}
}

// auditTo sends events to the control plane's audit log in the background
// (dropping them if it falls behind).
func auditTo(base, secret string, log *slog.Logger) func(egress.Event) {
	ch := make(chan egress.Event, 1000)
	hc := &http.Client{Timeout: 5 * time.Second}
	go func() {
		for e := range ch {
			body, _ := json.Marshal(map[string]any{"sandbox_id": e.SandboxID, "action": e.Action, "actor": "egress",
				"host": e.Host, "detail": e.Detail, "at": time.Now().Unix()})
			req, _ := http.NewRequest(http.MethodPost, strings.TrimRight(base, "/")+"/internal/audit", bytes.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+secret)
			req.Header.Set("Content-Type", "application/json")
			if resp, err := hc.Do(req); err != nil {
				log.Warn("audit", "err", err)
			} else {
				resp.Body.Close()
			}
		}
	}()
	return func(e egress.Event) {
		select {
		case ch <- e:
		default:
		}
	}
}
