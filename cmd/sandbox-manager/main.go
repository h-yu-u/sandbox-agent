// Command sandbox-manager runs the single-host control plane: it creates
// sandboxes as Docker containers (gVisor by default), proxies their API,
// serves {port}-{id} preview hosts and pauses idle sandboxes.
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

	"github.com/h-yu-u/sandbox-agent/internal/docker"
	"github.com/h-yu-u/sandbox-agent/internal/kube"
	"github.com/h-yu-u/sandbox-agent/internal/manager"
	"github.com/h-yu-u/sandbox-agent/internal/metrics"
)

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envInt(key string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(key)); err == nil {
		return v
	}
	return def
}

func main() {
	var (
		cfg  manager.Config
		hcfg manager.HTTPConfig
	)
	addr := flag.String("addr", env("MANAGER_ADDR", "127.0.0.1:8080"), "listen address")
	dockerHost := flag.String("docker-host", env("DOCKER_HOST", ""), "Docker daemon (default unix:///var/run/docker.sock)")
	flag.StringVar(&cfg.Image, "image", env("SANDBOX_IMAGE", "sandbox-agent/sandbox:dev"), "default sandbox image")
	flag.StringVar(&cfg.Runtime, "runtime", env("SANDBOX_RUNTIME", "runsc"), "container runtime: runsc (gVisor) or runc (no extra isolation; local dev only)")
	allow := flag.String("allow-runtimes", env("SANDBOX_ALLOW_RUNTIMES", ""), "comma-separated runtimes requests may choose (default: just --runtime)")
	flag.StringVar(&cfg.BindHost, "bind-host", env("SANDBOX_BIND_HOST", "127.0.0.1"), "host IP that sandbox APIs are published on")
	flag.StringVar(&cfg.Network, "network", env("SANDBOX_NETWORK", ""), "Docker network for sandboxes (default bridge)")
	mem := flag.Int("memory-mb", envInt("SANDBOX_MEMORY_MB", 4096), "default memory limit (MB)")
	cpus := flag.Float64("cpus", 2, "default CPU limit")
	idle := flag.Duration("idle-timeout", 15*time.Minute, "default idle timeout (standalone mode)")
	flag.StringVar(&cfg.OnIdle, "on-idle", env("SANDBOX_ON_IDLE", "pause"), "what to do with idle sandboxes: pause or delete")
	flag.StringVar(&hcfg.PublicURL, "public-url", env("MANAGER_PUBLIC_URL", ""), "external URL of the manager (default: from requests)")
	flag.StringVar(&hcfg.PreviewDomain, "preview-domain", env("PREVIEW_DOMAIN", "localhost"), "serve {port}-{id}.<domain> previews (empty disables)")
	flag.BoolVar(&hcfg.PublicPreviews, "public-previews", os.Getenv("PUBLIC_PREVIEWS") == "1", "previews need no token")
	var hb manager.HeartbeatConfig
	flag.StringVar(&hb.ControlPlaneURL, "controlplane-url", env("CONTROLPLANE_URL", ""), "run as a node of this control plane (enables heartbeats, disables local idle reaping)")
	flag.StringVar(&hb.Name, "node-name", env("NODE_NAME", ""), "node name (default: hostname)")
	flag.StringVar(&hb.AdvertiseURL, "advertise-url", env("NODE_ADVERTISE_URL", ""), "URL the control plane and gateway use to reach this node")
	flag.IntVar(&hb.Capacity, "capacity", envInt("NODE_CAPACITY", 20), "maximum sandboxes on this node")
	backend := flag.String("backend", env("SANDBOX_BACKEND", "docker"), "where sandboxes run: docker or kubernetes")
	kubeAPI := flag.String("kube-api", env("KUBE_API", ""), "Kubernetes API URL without auth, e.g. http://127.0.0.1:8001 from `kubectl proxy` (default: in-cluster service account)")
	var kcfg manager.K8sConfig
	flag.StringVar(&kcfg.Namespace, "k8s-namespace", env("K8S_NAMESPACE", "sandboxes"), "namespace for sandbox pods")
	runtimeClasses := flag.String("k8s-runtime-classes", env("K8S_RUNTIME_CLASSES", "runsc=gvisor"), "sandbox runtime -> RuntimeClass, e.g. runsc=gvisor,kata=kata-qemu (a runtime not listed uses the cluster default)")
	flag.StringVar(&kcfg.StorageClass, "k8s-storage-class", env("K8S_STORAGE_CLASS", ""), "StorageClass for workspaces (default: cluster default)")
	flag.StringVar(&kcfg.WorkspaceSize, "k8s-workspace-size", env("K8S_WORKSPACE_SIZE", "10Gi"), "workspace volume size")
	flag.StringVar(&kcfg.PullPolicy, "k8s-pull-policy", env("K8S_PULL_POLICY", "IfNotPresent"), "image pull policy")
	flag.StringVar(&cfg.EgressProxy, "egress-proxy", env("SANDBOX_EGRESS_PROXY", ""), "egress proxy URL as sandboxes see it, e.g. http://egress:3128 (requires --network to be an internal Docker network)")
	metricsAddr := flag.String("metrics-addr", env("METRICS_ADDR", ""), "serve Prometheus /metrics on this address (empty: off); keep it off public interfaces")
	flag.Parse()

	cfg.MemoryMB = int64(*mem)
	cfg.CPUs = *cpus
	cfg.IdleTimeout = *idle
	if *allow != "" {
		for _, r := range strings.Split(*allow, ",") {
			cfg.AllowRuntimes = append(cfg.AllowRuntimes, strings.TrimSpace(r))
		}
	}
	hcfg.APIKey = os.Getenv("MANAGER_API_KEY")
	if hb.ControlPlaneURL != "" {
		// As a node, the shared internal secret is both our API key and
		// what we present to the control plane.
		hb.Secret = os.Getenv("INTERNAL_SECRET")
		if hb.Secret == "" {
			slog.Error("INTERNAL_SECRET is required with --controlplane-url")
			os.Exit(1)
		}
		hcfg.APIKey = hb.Secret
		hcfg.PreviewDomain = "" // previews go through the gateway
		cfg.IdleTimeout = -1    // the control plane decides when to pause
		cfg.MaxSandboxes = hb.Capacity
		if hb.Name == "" {
			hb.Name, _ = os.Hostname()
		}
		if hb.AdvertiseURL == "" {
			hb.AdvertiseURL = "http://" + *addr
		}
	}

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if cfg.EgressProxy != "" {
		cfg.EgressSecret = []byte(env("EGRESS_SECRET", os.Getenv("INTERNAL_SECRET")))
		if len(cfg.EgressSecret) < 16 || (cfg.Network == "" && *backend == "docker") {
			log.Error("--egress-proxy needs EGRESS_SECRET or INTERNAL_SECRET, and with Docker --network (an internal network)")
			os.Exit(1)
		}
	}
	if hcfg.APIKey == "" {
		log.Warn("MANAGER_API_KEY is empty: the manager API is unauthenticated (local development only)")
	}
	if cfg.Runtime == "runc" {
		log.Warn("runtime runc: sandboxes are plain containers; use runsc (gVisor) for untrusted code")
	}

	var m *manager.Manager
	switch *backend {
	case "docker":
		d, err := docker.New(*dockerHost)
		if err != nil {
			log.Error("docker client", "err", err)
			os.Exit(1)
		}
		m = manager.New(cfg, d, log)
	case "kubernetes", "k8s":
		kc := kube.New(*kubeAPI)
		if *kubeAPI == "" {
			var err error
			if kc, err = kube.InCluster(); err != nil {
				log.Error("kubernetes client", "err", err)
				os.Exit(1)
			}
		}
		kcfg.RuntimeClass = map[string]string{}
		for _, kv := range strings.Split(*runtimeClasses, ",") {
			if k, v, ok := strings.Cut(strings.TrimSpace(kv), "="); ok {
				kcfg.RuntimeClass[k] = v
			}
		}
		m = manager.NewWithBackend(cfg, manager.NewK8sBackend(cfg, kcfg, kc), log)
	default:
		log.Error("unknown --backend", "backend", *backend)
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	if err := m.Check(cctx); err != nil {
		cancel()
		log.Error("startup check failed", "err", err)
		os.Exit(1)
	}
	cancel()
	go m.RunReaper(ctx)
	if hb.ControlPlaneURL != "" {
		go m.RunHeartbeat(ctx, hb)
		log.Info("running as node", "name", hb.Name, "controlplane", hb.ControlPlaneURL, "advertise", hb.AdvertiseURL)
	}

	metrics.Serve(ctx, *metricsAddr, slog.Default())
	srv := &http.Server{Addr: *addr, Handler: metrics.Instrument("manager", manager.NewServer(m, hcfg)), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	eff := m.Config()
	log.Info("sandbox-manager listening", "addr", *addr, "backend", *backend, "image", eff.Image, "runtime", eff.Runtime,
		"idle_timeout", eff.IdleTimeout, "on_idle", eff.OnIdle, "preview_domain", hcfg.PreviewDomain)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("server failed", "err", err)
		os.Exit(1)
	}
}
