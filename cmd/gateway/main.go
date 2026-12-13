// Command gateway serves {id}.<domain> (sandbox API, VNC, IDE) and
// {port}-{id}.<domain> (previews), routing through Redis to the nodes.
package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/gateway"
	"github.com/h-yu-u/sandbox-agent/internal/metrics"
	"github.com/h-yu-u/sandbox-agent/internal/routes"
)

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	var cfg gateway.Config
	addr := flag.String("addr", env("GATEWAY_ADDR", ":8000"), "listen address")
	redisURL := flag.String("redis-url", env("REDIS_URL", "redis://127.0.0.1:6379/0"), "Redis URL")
	flag.StringVar(&cfg.Domain, "domain", env("SANDBOX_DOMAIN", "sandbox.localhost"), "base domain: {id}.<domain> and {port}-{id}.<domain>")
	flag.StringVar(&cfg.ControlPlaneURL, "controlplane-url", env("CONTROLPLANE_URL", "http://127.0.0.1:8080"), "control plane URL (to wake paused sandboxes)")
	flag.BoolVar(&cfg.PublicPreviews, "public-previews", os.Getenv("PUBLIC_PREVIEWS") == "1", "previews need no access token")
	tlsCert := flag.String("tls-cert", env("TLS_CERT_FILE", ""), "wildcard certificate (PEM) for *.<domain>")
	tlsKey := flag.String("tls-key", env("TLS_KEY_FILE", ""), "private key (PEM)")
	metricsAddr := flag.String("metrics-addr", env("METRICS_ADDR", ""), "serve Prometheus /metrics on this address (empty: off); keep it off public interfaces")
	flag.Parse()

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	cfg.SigningKey = []byte(os.Getenv("TOKEN_SIGNING_KEY"))
	cfg.InternalSecret = os.Getenv("INTERNAL_SECRET")
	if len(cfg.SigningKey) < 32 || len(cfg.InternalSecret) < 16 {
		log.Error("TOKEN_SIGNING_KEY (>= 32 bytes) and INTERNAL_SECRET (>= 16 bytes) are required")
		os.Exit(1)
	}
	cfg.SecureCookies = *tlsCert != "" || os.Getenv("GATEWAY_BEHIND_TLS") == "1"

	rt, err := routes.New(*redisURL)
	if err != nil {
		log.Error("redis", "err", err)
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	for i := 0; ; i++ {
		if err = rt.Ping(ctx); err == nil || i == 30 {
			break
		}
		time.Sleep(time.Second)
	}
	if err != nil {
		log.Error("redis not reachable", "err", err)
		os.Exit(1)
	}

	metrics.Serve(ctx, *metricsAddr, log)
	srv := &http.Server{Addr: *addr, Handler: gateway.New(cfg, rt, log), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	log.Info("gateway listening", "addr", *addr, "domain", cfg.Domain, "tls", *tlsCert != "")
	if *tlsCert != "" {
		err = srv.ListenAndServeTLS(*tlsCert, *tlsKey)
	} else {
		err = srv.ListenAndServe()
	}
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("server failed", "err", err)
		os.Exit(1)
	}
}
