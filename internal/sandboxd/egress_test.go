package sandboxd

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// The forwarder adds credentials for both plain HTTP and CONNECT.
func TestLocalProxyAddsCredentials(t *testing.T) {
	var seen []string
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "tls-target") }))
	defer target.Close()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.Header.Get("Proxy-Authorization"))
		if r.Method == http.MethodConnect {
			c, err := (&netDialer{}).dial(r.Host)
			if err != nil {
				w.WriteHeader(502)
				return
			}
			hj, _ := w.(http.Hijacker)
			cl, _, _ := hj.Hijack()
			io.WriteString(cl, "HTTP/1.1 200 OK\r\n\r\n")
			go io.Copy(c, cl)
			io.Copy(cl, c)
			cl.Close()
			return
		}
		io.WriteString(w, "plain:"+r.URL.String())
	}))
	defer upstream.Close()
	u, _ := url.Parse(upstream.URL)
	u.User = url.UserPassword("sb1", "secret")
	lp := NewLocalProxy(u.String())
	if lp == nil {
		t.Fatal("nil proxy")
	}
	local := httptest.NewServer(lp)
	defer local.Close()
	lu, _ := url.Parse(local.URL)
	tr := &http.Transport{Proxy: http.ProxyURL(lu), TLSClientConfig: target.Client().Transport.(*http.Transport).TLSClientConfig}
	c := &http.Client{Transport: tr}

	resp, err := c.Get("http://example.test/x")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(b) != "plain:http://example.test/x" {
		t.Fatalf("plain: %s", b)
	}
	resp, err = c.Get(target.URL)
	if err != nil {
		t.Fatal(err)
	}
	b, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(b) != "tls-target" {
		t.Fatalf("connect: %s", b)
	}
	want := "Basic c2IxOnNlY3JldA==" // sb1:secret
	if len(seen) != 2 || !strings.HasSuffix(seen[0], want) || !strings.HasSuffix(seen[1], want) || !strings.HasPrefix(seen[1], "CONNECT") {
		t.Fatalf("upstream saw %v", seen)
	}
	if NewLocalProxy("http://egress:3128") != nil {
		t.Error("no credentials: no forwarder")
	}
}

type netDialer struct{}

func (netDialer) dial(addr string) (interface {
	io.ReadWriteCloser
}, error) {
	return net.Dial("tcp", addr)
}
