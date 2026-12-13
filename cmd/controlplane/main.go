// Command controlplane runs the multi-tenant control plane API.
package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/controlplane"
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
	var cfg controlplane.Config
	addr := flag.String("addr", env("CONTROLPLANE_ADDR", ":8080"), "listen address")
	dbURL := flag.String("database-url", env("DATABASE_URL", "postgres://sandbox:sandbox@127.0.0.1:5432/sandbox?sslmode=disable"), "PostgreSQL URL")
	redisURL := flag.String("redis-url", env("REDIS_URL", "redis://127.0.0.1:6379/0"), "Redis URL")
	flag.StringVar(&cfg.SandboxDomain, "sandbox-domain", env("SANDBOX_DOMAIN", "sandbox.localhost:8000"), "gateway base host (with port if not 80/443)")
	flag.StringVar(&cfg.GatewayScheme, "gateway-scheme", env("GATEWAY_SCHEME", "http"), "http or https")
	flag.StringVar(&cfg.DefaultImage, "default-image", env("DEFAULT_IMAGE", "sandbox-agent/sandbox:dev"), "image of the default template (created on first start)")
	flag.BoolVar(&cfg.AllowCustomImages, "allow-custom-images", os.Getenv("ALLOW_CUSTOM_IMAGES") == "1", "let API callers run any image")
	flag.DurationVar(&cfg.IdleTimeout, "idle-timeout", 15*time.Minute, "default idle timeout")
	flag.StringVar(&cfg.OnIdle, "on-idle", env("ON_IDLE", "pause"), "pause or delete idle sandboxes")
	flag.DurationVar(&cfg.TokenTTL, "token-ttl", time.Hour, "access token lifetime")
	egressAllow := flag.String("default-egress-allow", env("DEFAULT_EGRESS_ALLOW", "*"), "comma-separated hosts sandboxes may reach by default (*.host for subdomains, * for any public host, empty for none)")
	metricsAddr := flag.String("metrics-addr", env("METRICS_ADDR", ""), "serve Prometheus /metrics on this address (empty: off); keep it off public interfaces")
	flag.Parse()
	cfg.DefaultEgressAllow = []string{}
	for _, h := range strings.Split(*egressAllow, ",") {
		if h = strings.TrimSpace(h); h != "" {
			cfg.DefaultEgressAllow = append(cfg.DefaultEgressAllow, h)
		}
	}

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	cfg.AdminAPIKey = os.Getenv("ADMIN_API_KEY")
	cfg.InternalSecret = os.Getenv("INTERNAL_SECRET")
	cfg.SigningKey = []byte(os.Getenv("TOKEN_SIGNING_KEY"))
	if len(cfg.AdminAPIKey) < 16 || len(cfg.InternalSecret) < 16 || len(cfg.SigningKey) < 32 {
		log.Error("ADMIN_API_KEY (>= 16), INTERNAL_SECRET (>= 16) and TOKEN_SIGNING_KEY (>= 32 bytes) are required")
		os.Exit(1)
	}
	var err error
	if cfg.CredentialKeys, err = controlplane.ParseCredentialKeys(os.Getenv("CREDENTIALS_KEYS")); err != nil {
		log.Error("config", "err", err)
		os.Exit(1)
	}
	if len(cfg.CredentialKeys) == 0 {
		log.Warn("CREDENTIALS_KEYS is not set: stored credentials are sealed with a key derived from TOKEN_SIGNING_KEY")
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	store, err := controlplane.OpenStore(ctx, *dbURL)
	if err != nil {
		log.Error("database", "err", err)
		os.Exit(1)
	}
	defer store.Close()
	rt, err := routes.New(*redisURL)
	if err != nil {
		log.Error("redis", "err", err)
		os.Exit(1)
	}
	if err := rt.Ping(ctx); err != nil {
		log.Error("redis not reachable", "err", err)
		os.Exit(1)
	}
	svc := controlplane.NewService(cfg, store, rt, log)
	if err := svc.Bootstrap(ctx); err != nil {
		log.Error("bootstrap", "err", err)
		os.Exit(1)
	}
	if moved, broken, err := svc.ResealCredentials(ctx); err != nil {
		log.Warn("resealing credentials", "err", err)
	} else if moved+broken > 0 {
		log.Info("credentials moved to the current key", "moved", moved, "unreadable", broken)
	}
	go svc.RunReaper(ctx)
	go svc.RunAuditConsumer(ctx)

	api := controlplane.NewServer(svc)
	api.Extra = webHandler()
	metrics.Serve(ctx, *metricsAddr, log)
	go svc.RunStats(ctx, 15*time.Second)
	srv := &http.Server{Addr: *addr, Handler: metrics.Instrument("controlplane", api), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	log.Info("control plane listening", "addr", *addr, "sandbox_domain", cfg.SandboxDomain)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("server failed", "err", err)
		os.Exit(1)
	}
}
