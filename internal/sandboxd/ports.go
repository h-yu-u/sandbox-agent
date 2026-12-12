package sandboxd

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ListeningPort is a TCP port something listens on inside the sandbox.
type ListeningPort struct {
	Port     int    `json:"port"`
	Address  string `json:"address"`  // bound address, e.g. 0.0.0.0 or 127.0.0.1
	Internal bool   `json:"internal"` // sandbox system service (sandboxd, CDP, VNC, IDE)
}

// parseProcNetTCP parses /proc/net/tcp or /proc/net/tcp6 content and
// returns sockets in LISTEN state (st == 0A).
func parseProcNetTCP(r io.Reader, v6 bool) ([]ListeningPort, error) {
	var out []ListeningPort
	sc := bufio.NewScanner(r)
	first := true
	for sc.Scan() {
		if first { // header
			first = false
			continue
		}
		f := strings.Fields(sc.Text())
		if len(f) < 4 || f[3] != "0A" {
			continue
		}
		hostHex, portHex, ok := strings.Cut(f[1], ":")
		if !ok {
			continue
		}
		port, err := strconv.ParseUint(portHex, 16, 16)
		if err != nil {
			continue
		}
		ip, err := decodeProcIP(hostHex, v6)
		if err != nil {
			continue
		}
		out = append(out, ListeningPort{Port: int(port), Address: ip.String()})
	}
	return out, sc.Err()
}

// decodeProcIP decodes the kernel's hex address: little-endian 32-bit words.
func decodeProcIP(h string, v6 bool) (net.IP, error) {
	want := 8
	if v6 {
		want = 32
	}
	if len(h) != want {
		return nil, errors.New("bad address length")
	}
	ip := make(net.IP, want/2)
	for w := 0; w < want/8; w++ {
		word, err := strconv.ParseUint(h[w*8:w*8+8], 16, 32)
		if err != nil {
			return nil, err
		}
		ip[w*4+0] = byte(word)
		ip[w*4+1] = byte(word >> 8)
		ip[w*4+2] = byte(word >> 16)
		ip[w*4+3] = byte(word >> 24)
	}
	if v4 := ip.To4(); v4 != nil && v6 {
		return v4, nil
	}
	return ip, nil
}

// ListPorts returns the sandbox's listening TCP ports, deduplicated.
func (s *Server) ListPorts() ([]ListeningPort, error) {
	internal := map[int]bool{}
	for _, p := range s.cfg.InternalPorts {
		internal[p] = true
	}
	for _, a := range []string{s.cfg.Addr, s.cfg.CDPAddr, s.cfg.VNCAddr, s.cfg.IDEAddr} {
		if _, p, err := net.SplitHostPort(a); err == nil {
			if n, err := strconv.Atoi(p); err == nil {
				internal[n] = true
			}
		}
	}
	seen := map[int]*ListeningPort{}
	var firstErr error
	for _, f := range []struct {
		path string
		v6   bool
	}{{"/proc/net/tcp", false}, {"/proc/net/tcp6", true}} {
		fh, err := os.Open(f.path)
		if err != nil {
			if firstErr == nil && !errors.Is(err, os.ErrNotExist) {
				firstErr = err
			}
			continue
		}
		ports, err := parseProcNetTCP(fh, f.v6)
		fh.Close()
		if err != nil && firstErr == nil {
			firstErr = err
		}
		for _, p := range ports {
			if prev, ok := seen[p.Port]; ok {
				// Prefer reporting a wildcard bind over loopback.
				if ip := net.ParseIP(p.Address); ip != nil && ip.IsUnspecified() {
					prev.Address = p.Address
				}
				continue
			}
			p.Internal = internal[p.Port]
			seen[p.Port] = &p
		}
	}
	out := make([]ListeningPort, 0, len(seen))
	for _, p := range seen {
		out = append(out, *p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Port < out[j].Port })
	if len(out) == 0 && firstErr != nil {
		return nil, firstErr
	}
	return out, nil
}

// GET /ports?all=1  -> listening ports (system services hidden unless all=1)
func (s *Server) handlePorts(w http.ResponseWriter, r *http.Request) {
	ports, err := s.ListPorts()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	all := r.URL.Query().Get("all") == "1"
	out := make([]ListeningPort, 0, len(ports))
	for _, p := range ports {
		if all || !p.Internal {
			out = append(out, p)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ports": out})
}

// ---- reverse proxies ----

// stripAuth removes sandboxd credentials so they never reach user code.
// The app's own Authorization header or ?token= parameter is kept unless it
// is the sandbox token.
func stripAuth(r *http.Request, token string) {
	if token != "" && r.Header.Get("Authorization") == "Bearer "+token {
		r.Header.Del("Authorization")
	}
	r.Header.Del("X-Sandbox-Token")
	r.Header.Del("X-Sandbox-Port")
	if q := r.URL.Query(); token != "" && q.Get("token") == token {
		q.Del("token")
		r.URL.RawQuery = q.Encode()
	}
	if cookies := r.Cookies(); len(cookies) > 0 {
		r.Header.Del("Cookie")
		for _, c := range cookies {
			if c.Name != "sandbox_token" {
				r.AddCookie(c)
			}
		}
	}
}

func parsePort(p string) (int, error) {
	n, err := strconv.Atoi(p)
	if err != nil || n < 1 || n > 65535 {
		return 0, fmt.Errorf("bad port %q", p)
	}
	return n, nil
}

func newLocalProxy(port int, rewritePath func(string) string, token string) *httputil.ReverseProxy {
	target := &url.URL{Scheme: "http", Host: "127.0.0.1:" + strconv.Itoa(port)}
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			if rewritePath != nil {
				pr.Out.URL.Path = rewritePath(pr.In.URL.Path)
				pr.Out.URL.RawPath = ""
			}
			pr.Out.Host = pr.In.Host // dev servers often check Host (vite allowedHosts)
			pr.SetXForwarded()
			stripAuth(pr.Out, token)
		},
		FlushInterval: -1, // stream SSE / chunked responses immediately
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			writeError(w, http.StatusBadGateway, fmt.Errorf("nothing is serving port %d in the sandbox yet: %v", port, err))
		},
	}
}

// /proxy/{port}/... -> 127.0.0.1:{port}/...  (prefix stripped)
// Handy for APIs and quick checks; apps that use absolute asset paths work
// best through the gateway's {port}-{id} host routing instead.
func (s *Server) handlePortProxyPath(w http.ResponseWriter, r *http.Request) {
	port, err := parsePort(r.PathValue("port"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	prefix := "/proxy/" + strconv.Itoa(port)
	newLocalProxy(port, func(p string) string {
		p = strings.TrimPrefix(p, prefix)
		if p == "" {
			p = "/"
		}
		return p
	}, s.cfg.Token).ServeHTTP(w, r)
}

// X-Sandbox-Port: N  -> 127.0.0.1:N with the path unchanged.
func (s *Server) handlePortProxyHeader(w http.ResponseWriter, r *http.Request, p string) {
	port, err := parsePort(p)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	newLocalProxy(port, nil, s.cfg.Token).ServeHTTP(w, r)
}

func (s *Server) prefixProxy(addr, prefix string, keepPrefix bool) http.Handler {
	target := &url.URL{Scheme: "http", Host: addr}
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			if !keepPrefix {
				p := strings.TrimPrefix(pr.In.URL.Path, prefix)
				if !strings.HasPrefix(p, "/") {
					p = "/" + p
				}
				pr.Out.URL.Path = p
				pr.Out.URL.RawPath = ""
			}
			pr.SetXForwarded()
			stripAuth(pr.Out, s.cfg.Token)
		},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			writeError(w, http.StatusBadGateway, fmt.Errorf("%s is not available: %v", prefix, err))
		},
	}
}

// /vnc/ -> noVNC + websockify. Open /vnc/vnc.html?path=vnc/websockify&autoconnect=1&resize=remote
func (s *Server) vncProxy() http.Handler {
	return s.prefixProxy(s.cfg.VNCAddr, "/vnc", false)
}

// /ide/ -> code-server (it supports being served under a sub-path).
func (s *Server) ideProxy() http.Handler {
	return s.prefixProxy(s.cfg.IDEAddr, "/ide", false)
}

// tokenCookie lets browsers that opened a URL with ?token= keep loading
// sub-resources (noVNC assets, IDE, previews) without the query parameter.
// The cookie is scoped to the gateway prefix when there is one, so that
// several sandboxes behind one host do not overwrite each other's cookie.
func tokenCookie(token, prefix string) *http.Cookie {
	path := strings.TrimSuffix(prefix, "/") + "/"
	return &http.Cookie{Name: "sandbox_token", Value: token, Path: path, HttpOnly: true,
		SameSite: http.SameSiteLaxMode, Expires: time.Now().Add(24 * time.Hour)}
}
