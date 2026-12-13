// Package metrics holds the Prometheus metrics of every sandbox-agent
// service and serves them on a separate listener (--metrics-addr), never on
// a public port.
package metrics

import (
	"bufio"
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// Sandbox start-up and wake-up latencies: from 10 ms (a Docker unfreeze) to
// ~2 min (a cold start that pulls an image).
var latencyBuckets = []float64{.01, .025, .05, .1, .25, .5, 1, 2, 4, 8, 15, 30, 60, 120}

var (
	// Control plane.
	SandboxCreate = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "sandbox_create_duration_seconds", Help: "Time to create a sandbox, until sandboxd answers.", Buckets: latencyBuckets,
	}, []string{"outcome"})
	Sandboxes = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "sandboxes", Help: "Live sandboxes by state.",
	}, []string{"state"})
	NodeCapacity = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "sandbox_node_capacity", Help: "Sandboxes a node accepts.",
	}, []string{"node"})
	NodeSandboxes = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "sandbox_node_sandboxes", Help: "Sandboxes scheduled on a node (creating, running, paused, hibernated).",
	}, []string{"node"})
	NodeOnline = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "sandbox_node_online", Help: "1 if the node sent a heartbeat recently.",
	}, []string{"node"})
	Reaped = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "sandbox_reaped_total", Help: "Idle sandboxes paused or deleted by the reaper.",
	}, []string{"action"})

	// Gateway.
	GatewayRequests = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "sandbox_gateway_requests_total", Help: "Requests through the gateway.",
	}, []string{"kind", "code"})
	GatewayStreams = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "sandbox_gateway_open_streams", Help: "Open WebSocket and streaming connections (terminals, VNC, log follows).",
	})
	Wake = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "sandbox_wake_duration_seconds", Help: "Time a request waited for a paused or hibernated sandbox to wake.", Buckets: latencyBuckets,
	}, []string{"outcome"})

	// Node (sandbox-manager).
	Resume = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "sandbox_resume_duration_seconds", Help: "Time to resume a sandbox on its node, until sandboxd answers.", Buckets: latencyBuckets,
	}, []string{"from"})

	// Egress proxy.
	EgressRequests = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "sandbox_egress_requests_total", Help: "Outbound requests and tunnels by decision (allowed, denied, rate_limited, credential).",
	}, []string{"decision"})
	EgressTunnels = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "sandbox_egress_open_tunnels", Help: "Open CONNECT tunnels.",
	})

	// Every HTTP service.
	HTTPRequests = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "sandbox_http_request_duration_seconds", Help: "API request latency.", Buckets: prometheus.DefBuckets,
	}, []string{"service", "code"})
)

// Since observes the time since t on h.
func Since(h prometheus.Observer, t time.Time) { h.Observe(time.Since(t).Seconds()) }

// Code groups a status code: "2xx", "4xx", ...
func Code(status int) string {
	if status < 100 || status > 599 {
		return "other"
	}
	return strconv.Itoa(status/100) + "xx"
}

// Instrument records the latency of every request handled by h, except
// WebSocket upgrades (their "latency" is the session length).
func Instrument(service string, h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			h.ServeHTTP(w, r)
			return
		}
		start := time.Now()
		sw := &StatusWriter{ResponseWriter: w, Status: http.StatusOK}
		h.ServeHTTP(sw, r)
		HTTPRequests.WithLabelValues(service, Code(sw.Status)).Observe(time.Since(start).Seconds())
	})
}

// StatusWriter remembers the status code written through it.
type StatusWriter struct {
	http.ResponseWriter
	Status int
}

func (w *StatusWriter) WriteHeader(code int) { w.Status = code; w.ResponseWriter.WriteHeader(code) }

// Unwrap lets http.ResponseController reach Flush and Hijack.
func (w *StatusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Hijack is for WebSocket libraries that assert http.Hijacker directly.
func (w *StatusWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("hijack not supported")
	}
	w.Status = http.StatusSwitchingProtocols
	return h.Hijack()
}

func (w *StatusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Serve exposes /metrics on addr until ctx ends; addr "" does nothing.
func Serve(ctx context.Context, addr string, log *slog.Logger) {
	if addr == "" {
		return
	}
	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	go func() {
		log.Info("metrics listening", "addr", addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("metrics server", "err", err)
		}
	}()
}
