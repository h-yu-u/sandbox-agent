package sandboxd

import (
	"bufio"
	"context"
	"encoding/base64"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"time"
)

// LocalProxy forwards to the sandbox's egress proxy, adding its
// credentials. Chromium cannot take credentials in --proxy-server, so it
// points at this unauthenticated listener on 127.0.0.1 instead.
type LocalProxy struct {
	upstream *url.URL // http://id:token@host:port
	auth     string
	rp       *httputil.ReverseProxy
}

// NewLocalProxy returns nil if upstream has no credentials.
func NewLocalProxy(upstream string) *LocalProxy {
	u, err := url.Parse(upstream)
	if err != nil || u.User == nil || u.Host == "" {
		return nil
	}
	pw, _ := u.User.Password()
	lp := &LocalProxy{upstream: u, auth: "Basic " + base64.StdEncoding.EncodeToString([]byte(u.User.Username()+":"+pw))}
	lp.rp = &httputil.ReverseProxy{
		Transport: &http.Transport{Proxy: http.ProxyURL(u), ForceAttemptHTTP2: false, IdleConnTimeout: 90 * time.Second},
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL = pr.In.URL
			pr.Out.Host = pr.In.Host
		},
		FlushInterval: -1,
	}
	return lp
}

// ListenAndServe serves on addr (e.g. 127.0.0.1:3129) until ctx ends.
func (lp *LocalProxy) ListenAndServe(ctx context.Context, addr string, log *slog.Logger) {
	srv := &http.Server{Addr: addr, Handler: lp, ReadHeaderTimeout: 30 * time.Second}
	go func() { <-ctx.Done(); srv.Close() }()
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed && log != nil {
		log.Warn("local egress proxy", "err", err)
	}
}

func (lp *LocalProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect {
		if !r.URL.IsAbs() {
			http.Error(w, "forward proxy", http.StatusBadRequest)
			return
		}
		lp.rp.ServeHTTP(w, r)
		return
	}
	up, err := net.DialTimeout("tcp", lp.upstream.Host, 15*time.Second)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	req := "CONNECT " + r.Host + " HTTP/1.1\r\nHost: " + r.Host + "\r\nProxy-Authorization: " + lp.auth + "\r\n\r\n"
	if _, err := io.WriteString(up, req); err != nil {
		up.Close()
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	br := bufio.NewReader(up)
	resp, err := http.ReadResponse(br, r)
	if err != nil {
		up.Close()
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	if resp.StatusCode != http.StatusOK {
		defer up.Close()
		defer resp.Body.Close()
		for k, v := range resp.Header {
			w.Header()[k] = v
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		up.Close()
		return
	}
	client, cbuf, err := hj.Hijack()
	if err != nil {
		up.Close()
		return
	}
	_, _ = io.WriteString(client, "HTTP/1.1 200 Connection established\r\n\r\n")
	go func() {
		if n := cbuf.Reader.Buffered(); n > 0 {
			b, _ := cbuf.Reader.Peek(n)
			_, _ = up.Write(b)
		}
		_, _ = io.Copy(up, client)
		if tc, ok := up.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
	}()
	_, _ = io.Copy(client, br) // br holds anything buffered after the 200
	client.Close()
	up.Close()
}
