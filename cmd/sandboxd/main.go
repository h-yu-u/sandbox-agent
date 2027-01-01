// Command sandboxd is the daemon that runs inside each sandbox.
package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/sandboxd"
)

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "replay" {
		os.Exit(runReplay(os.Args[2:]))
	}
	var cfg sandboxd.Config
	flag.StringVar(&cfg.Addr, "addr", env("SANDBOXD_ADDR", ":49983"), "listen address")
	flag.StringVar(&cfg.Workspace, "workspace", env("SANDBOXD_WORKSPACE", "/workspace"), "default working directory")
	flag.StringVar(&cfg.CDPAddr, "cdp", env("SANDBOXD_CDP_ADDR", "127.0.0.1:9222"), "Chromium remote debugging address")
	flag.StringVar(&cfg.VNCAddr, "vnc", env("SANDBOXD_VNC_ADDR", "127.0.0.1:6080"), "noVNC/websockify address")
	flag.StringVar(&cfg.IDEAddr, "ide", env("SANDBOXD_IDE_ADDR", ""), "code-server address (empty disables /ide/)")
	flag.StringVar(&cfg.Shell, "shell", env("SANDBOXD_SHELL", "/bin/bash"), "shell for commands and terminals")
	internal := flag.String("internal-ports", env("SANDBOXD_INTERNAL_PORTS", "5900"), "comma-separated ports hidden from /ports")
	flag.Parse()

	// The token comes from the environment or a file, never from flags, so
	// it does not show in `ps`.
	cfg.Token = os.Getenv("SANDBOXD_TOKEN")
	if f := os.Getenv("SANDBOXD_TOKEN_FILE"); cfg.Token == "" && f != "" {
		b, err := os.ReadFile(f)
		if err != nil {
			slog.Error("cannot read token file", "err", err)
			os.Exit(1)
		}
		cfg.Token = strings.TrimSpace(string(b))
	}
	for _, p := range strings.Split(*internal, ",") {
		if n, err := strconv.Atoi(strings.TrimSpace(p)); err == nil {
			cfg.InternalPorts = append(cfg.InternalPorts, n)
		}
	}
	// Do not leak the token to processes started by the agent.
	os.Unsetenv("SANDBOXD_TOKEN")
	os.Unsetenv("SANDBOXD_TOKEN_FILE")

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if cfg.Token == "" {
		log.Warn("SANDBOXD_TOKEN is empty: the API is unauthenticated")
	}
	if err := os.MkdirAll(cfg.Workspace, 0o755); err != nil {
		log.Warn("cannot create workspace", "err", err)
	}

	srv := sandboxd.New(cfg, log)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	// With egress control, Chromium uses this credential-free forwarder
	// (see start-chromium.sh); CLI tools use HTTPS_PROXY directly.
	if lp := sandboxd.NewLocalProxy(env("HTTPS_PROXY", os.Getenv("https_proxy"))); lp != nil {
		go lp.ListenAndServe(ctx, env("SANDBOXD_LOCAL_PROXY_ADDR", "127.0.0.1:3129"), log)
	}
	httpSrv := &http.Server{Addr: cfg.Addr, Handler: srv, ReadHeaderTimeout: 10 * time.Second}

	go func() {
		<-ctx.Done()
		log.Info("shutting down")
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(sctx)
		srv.Close()
	}()
	log.Info("sandboxd listening", "addr", cfg.Addr, "workspace", cfg.Workspace)
	if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("server failed", "err", err)
		os.Exit(1)
	}
}
