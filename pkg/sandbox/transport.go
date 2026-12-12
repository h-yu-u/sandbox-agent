package sandbox

import (
	"context"
	"net"
	"net/http"
	"strings"
	"time"
)

// DefaultHTTPClient resolves *.localhost to the loopback address (RFC 6761),
// as browsers do, so a local platform at sandbox.localhost works without
// DNS or /etc/hosts entries. Other names resolve normally.
var DefaultHTTPClient = &http.Client{Transport: newTransport()}

func newTransport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	d := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	t.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if host, port, err := net.SplitHostPort(addr); err == nil {
			if h := strings.TrimSuffix(strings.ToLower(host), "."); h == "localhost" || strings.HasSuffix(h, ".localhost") {
				addr = net.JoinHostPort("127.0.0.1", port)
			}
		}
		return d.DialContext(ctx, network, addr)
	}
	return t
}
