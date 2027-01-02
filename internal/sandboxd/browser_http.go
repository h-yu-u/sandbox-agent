package sandboxd

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"
)

func browserCtx(r *http.Request) (context.Context, context.CancelFunc) {
	return context.WithTimeout(r.Context(), 60*time.Second)
}

// GET /browser/cdp -> CDP endpoints rewritten to go through sandboxd, so a
// client outside the sandbox can do playwright.chromium.connectOverCDP(url).
func (s *Server) handleBrowserCDPInfo(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := browserCtx(r)
	defer cancel()
	v, err := s.browser.Version(ctx)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err)
		return
	}
	base := publicBase(r)
	out := map[string]any{
		"browser":      v["Browser"],
		"http_url":     base + "/cdp",
		"internal_url": "http://" + s.cfg.CDPAddr,
	}
	if ws, ok := v["webSocketDebuggerUrl"].(string); ok {
		if u, err := url.Parse(ws); err == nil {
			out["ws_url"] = "ws" + strings.TrimPrefix(base, "http") + "/cdp" + u.Path
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// /cdp/* -> Chromium's debugging endpoint. Chromium only accepts Host
// headers that are localhost or an IP, so the Host is rewritten, and
// webSocketDebuggerUrl values in /json responses point back at /cdp.
func (s *Server) cdpProxy() http.Handler {
	target := &url.URL{Scheme: "http", Host: s.cfg.CDPAddr}
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.URL.Path = strings.TrimPrefix(pr.In.URL.Path, "/cdp")
			pr.Out.URL.RawPath = ""
			pr.Out.Host = s.cfg.CDPAddr
			pr.Out.Header.Del("Origin")
			stripAuth(pr.Out, s.cfg.Token)
			pr.Out = pr.Out.WithContext(context.WithValue(pr.Out.Context(), publicBaseKey{}, publicBase(pr.In)))
		},
		ModifyResponse: func(resp *http.Response) error {
			if !strings.HasPrefix(resp.Request.URL.Path, "/json") {
				return nil
			}
			base, _ := resp.Request.Context().Value(publicBaseKey{}).(string)
			body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
			resp.Body.Close()
			if err != nil {
				return err
			}
			wsBase := "ws" + strings.TrimPrefix(base, "http") // http->ws, https->wss
			body = []byte(strings.NewReplacer(
				"ws://"+s.cfg.CDPAddr+"/", wsBase+"/cdp/",
				"ws="+s.cfg.CDPAddr+"/", "ws="+strings.TrimPrefix(strings.TrimPrefix(base, "https://"), "http://")+"/cdp/",
			).Replace(string(body)))
			resp.Body = io.NopCloser(bytes.NewReader(body))
			resp.ContentLength = int64(len(body))
			resp.Header.Set("Content-Length", strconv.Itoa(len(body)))
			return nil
		},
	}
}

type publicBaseKey struct{}

// publicBase is the URL prefix (scheme://host[/prefix]) under which the
// client reached sandboxd, honouring X-Forwarded-* from the gateway.
func publicBase(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	host := r.Host
	if fh := r.Header.Get("X-Forwarded-Host"); fh != "" {
		host = fh
	}
	return scheme + "://" + host + strings.TrimSuffix(r.Header.Get("X-Forwarded-Prefix"), "/")
}

func (s *Server) handleBrowserGoto(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URL       string `json:"url"`
		TimeoutMS int    `json:"timeout_ms,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil || req.URL == "" {
		writeError(w, http.StatusBadRequest, errOr(err, "url is required"))
		return
	}
	if !strings.Contains(req.URL, "://") && !strings.HasPrefix(req.URL, "about:") {
		req.URL = "http://" + req.URL // "localhost:3000" -> "http://localhost:3000"
	}
	timeout := 30 * time.Second
	if req.TimeoutMS > 0 {
		timeout = time.Duration(req.TimeoutMS) * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout+10*time.Second)
	defer cancel()
	pi, loaded, err := s.browser.Goto(ctx, req.URL, timeout)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"url": pi.URL, "title": pi.Title, "loaded": loaded})
}

func (s *Server) handleBrowserClick(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Target
		Button string `json:"button,omitempty"`
		Clicks int    `json:"clicks,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	ctx, cancel := browserCtx(r)
	defer cancel()
	pi, err := s.browser.Click(ctx, req.Target, req.Button, req.Clicks)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, pi)
}

func (s *Server) handleBrowserType(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Target
		Text   string `json:"text"`
		Clear  bool   `json:"clear,omitempty"`
		Submit bool   `json:"submit,omitempty"`
		// Private marks a value the user typed in for this page, such as a
		// password or an SMS code.
		Private bool `json:"private,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	ctx, cancel := browserCtx(r)
	defer cancel()
	if err := s.browser.Type(ctx, req.Target, req.Text, req.Clear, req.Submit, req.Private); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleBrowserPress(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Keys []string `json:"keys"`
		Key  string   `json:"key,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if req.Key != "" {
		req.Keys = append(req.Keys, req.Key)
	}
	if len(req.Keys) == 0 {
		writeError(w, http.StatusBadRequest, errOr(nil, "key or keys is required"))
		return
	}
	ctx, cancel := browserCtx(r)
	defer cancel()
	if err := s.browser.Press(ctx, req.Keys); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleBrowserScroll(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Target
		DX float64 `json:"dx,omitempty"`
		DY float64 `json:"dy,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if req.DX == 0 && req.DY == 0 {
		req.DY = 600
	}
	ctx, cancel := browserCtx(r)
	defer cancel()
	if err := s.browser.Scroll(ctx, req.Target, req.DX, req.DY); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleBrowserEval(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Expression string `json:"expression"`
	}
	if err := decodeJSON(r, &req); err != nil || req.Expression == "" {
		writeError(w, http.StatusBadRequest, errOr(err, "expression is required"))
		return
	}
	ctx, cancel := browserCtx(r)
	defer cancel()
	v, err := s.browser.Eval(ctx, req.Expression)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"value": v})
}

// GET /browser/screenshot?full_page=1&format=png|jpeg&quality=80
func (s *Server) handleBrowserScreenshot(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	format := q.Get("format")
	if format != "jpeg" {
		format = "png"
	}
	quality, _ := strconv.Atoi(q.Get("quality"))
	full := q.Get("full_page") == "1" || q.Get("full_page") == "true"
	ctx, cancel := browserCtx(r)
	defer cancel()
	img, err := s.browser.Screenshot(ctx, full, format, quality)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	w.Header().Set("Content-Type", "image/"+format)
	w.Header().Set("Content-Length", strconv.Itoa(len(img)))
	_, _ = w.Write(img)
}

// GET /browser/snapshot?max_lines=1500&format=text|json
func (s *Server) handleBrowserSnapshot(w http.ResponseWriter, r *http.Request) {
	maxLines, _ := strconv.Atoi(r.URL.Query().Get("max_lines"))
	if maxLines <= 0 {
		maxLines = 1500
	}
	ctx, cancel := browserCtx(r)
	defer cancel()
	pi, tree, err := s.browser.Snapshot(ctx, maxLines)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	if r.URL.Query().Get("format") == "text" {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("url: " + pi.URL + "\ntitle: " + pi.Title + "\n\n" + tree))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"url": pi.URL, "title": pi.Title, "tree": tree})
}

type msgError string

func (e msgError) Error() string { return string(e) }

func errOr(err error, msg string) error {
	if err != nil {
		return err
	}
	return msgError(msg)
}
