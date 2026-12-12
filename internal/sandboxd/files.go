package sandboxd

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/gorilla/websocket"
)

// The whole sandbox belongs to the agent, so paths are not jailed to the
// workspace; relative paths are resolved against it for convenience.
func (s *Server) resolve(p string) (string, error) {
	if p == "" {
		return "", errors.New("path is required")
	}
	if strings.HasPrefix(p, "~/") || p == "~" {
		home, _ := os.UserHomeDir()
		p = filepath.Join(home, strings.TrimPrefix(p, "~"))
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(s.cfg.Workspace, p)
	}
	return filepath.Clean(p), nil
}

// FileInfo describes one directory entry.
type FileInfo struct {
	Name    string    `json:"name"`
	Path    string    `json:"path"`
	Type    string    `json:"type"` // file | dir | symlink | other
	Size    int64     `json:"size"`
	Mode    string    `json:"mode"`
	ModTime time.Time `json:"mod_time"`
}

func toFileInfo(path string, fi fs.FileInfo) FileInfo {
	t := "other"
	switch {
	case fi.Mode()&fs.ModeSymlink != 0:
		t = "symlink"
	case fi.IsDir():
		t = "dir"
	case fi.Mode().IsRegular():
		t = "file"
	}
	return FileInfo{Name: fi.Name(), Path: path, Type: t, Size: fi.Size(), Mode: fi.Mode().String(), ModTime: fi.ModTime()}
}

func fsStatus(err error) int {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return http.StatusNotFound
	case errors.Is(err, fs.ErrPermission):
		return http.StatusForbidden
	case errors.Is(err, fs.ErrExist):
		return http.StatusConflict
	default:
		return http.StatusInternalServerError
	}
}

// GET /files/read?path=   -> raw bytes
func (s *Server) handleFileRead(w http.ResponseWriter, r *http.Request) {
	p, err := s.resolve(r.URL.Query().Get("path"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	f, err := os.Open(p)
	if err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	if fi.IsDir() {
		writeError(w, http.StatusBadRequest, fmt.Errorf("%s is a directory", p))
		return
	}
	ct := mime.TypeByExtension(filepath.Ext(p))
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	http.ServeContent(w, r, fi.Name(), fi.ModTime(), f)
}

// POST /files/write?path=&mode=0644&append=1  body: raw bytes
// Parent directories are created.
func (s *Server) handleFileWrite(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	p, err := s.resolve(q.Get("path"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	mode := os.FileMode(0o644)
	if m := q.Get("mode"); m != "" {
		v, err := strconv.ParseUint(m, 8, 32)
		if err != nil {
			writeError(w, http.StatusBadRequest, fmt.Errorf("bad mode %q", m))
			return
		}
		mode = os.FileMode(v)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	flags := os.O_CREATE | os.O_WRONLY | os.O_TRUNC
	if q.Get("append") == "1" || q.Get("append") == "true" {
		flags = os.O_CREATE | os.O_WRONLY | os.O_APPEND
	}
	f, err := os.OpenFile(p, flags, mode)
	if err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	n, copyErr := io.Copy(f, r.Body)
	closeErr := f.Close()
	if err := errors.Join(copyErr, closeErr); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": p, "bytes": n})
}

// GET /files/list?path=&recursive=1&max_depth=3&hidden=1
func (s *Server) handleFileList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	path := q.Get("path")
	if path == "" {
		path = s.cfg.Workspace
	}
	root, err := s.resolve(path)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	recursive := q.Get("recursive") == "1" || q.Get("recursive") == "true"
	showHidden := q.Get("hidden") == "1" || q.Get("hidden") == "true"
	maxDepth := 3
	if v, err := strconv.Atoi(q.Get("max_depth")); err == nil && v > 0 {
		maxDepth = v
	}
	const limit = 5000
	var out []FileInfo
	truncated := false

	if !recursive {
		entries, err := os.ReadDir(root)
		if err != nil {
			writeError(w, fsStatus(err), err)
			return
		}
		for _, e := range entries {
			if !showHidden && strings.HasPrefix(e.Name(), ".") {
				continue
			}
			fi, err := e.Info()
			if err != nil {
				continue
			}
			out = append(out, toFileInfo(filepath.Join(root, e.Name()), fi))
		}
	} else {
		err = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				if p == root {
					return err
				}
				return nil
			}
			if p == root {
				return nil
			}
			rel, _ := filepath.Rel(root, p)
			depth := strings.Count(rel, string(filepath.Separator)) + 1
			name := d.Name()
			skipDir := d.IsDir() && (name == "node_modules" || name == ".git" || name == "__pycache__" || name == ".venv")
			if !showHidden && strings.HasPrefix(name, ".") {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			fi, err := d.Info()
			if err == nil {
				out = append(out, toFileInfo(p, fi))
			}
			if len(out) >= limit {
				truncated = true
				return filepath.SkipAll
			}
			if d.IsDir() && (skipDir || depth >= maxDepth) {
				return filepath.SkipDir
			}
			return nil
		})
		if err != nil {
			writeError(w, fsStatus(err), err)
			return
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	if out == nil {
		out = []FileInfo{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": root, "entries": out, "truncated": truncated})
}

// GET /files/stat?path=
func (s *Server) handleFileStat(w http.ResponseWriter, r *http.Request) {
	p, err := s.resolve(r.URL.Query().Get("path"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	fi, err := os.Lstat(p)
	if err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	writeJSON(w, http.StatusOK, toFileInfo(p, fi))
}

// POST /files/mkdir {"path": "..."}
func (s *Server) handleFileMkdir(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	p, err := s.resolve(req.Path)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if err := os.MkdirAll(p, 0o755); err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": p})
}

// POST /files/move {"from": "...", "to": "..."}
func (s *Server) handleFileMove(w http.ResponseWriter, r *http.Request) {
	var req struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	from, err := s.resolve(req.From)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	to, err := s.resolve(req.To)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	if err := os.Rename(from, to); err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"from": from, "to": to})
}

// DELETE /files?path=&recursive=1
func (s *Server) handleFileDelete(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	p, err := s.resolve(q.Get("path"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if p == "/" || p == s.cfg.Workspace {
		writeError(w, http.StatusBadRequest, fmt.Errorf("refusing to delete %s", p))
		return
	}
	if _, err := os.Lstat(p); err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	if q.Get("recursive") == "1" || q.Get("recursive") == "true" {
		err = os.RemoveAll(p)
	} else {
		err = os.Remove(p)
	}
	if err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": p})
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  32 << 10,
	WriteBufferSize: 32 << 10,
	// Auth is enforced by the token; the gateway serves previews on other
	// origins, so origin checks would only get in the way here.
	CheckOrigin: func(*http.Request) bool { return true },
}

// FileEvent is one change reported by /files/watch.
type FileEvent struct {
	Op   string    `json:"op"` // create | write | remove | rename | chmod
	Path string    `json:"path"`
	Time time.Time `json:"time"`
}

// GET /files/watch?path=&recursive=1  (WebSocket, JSON FileEvent messages)
func (s *Server) handleFileWatch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	path := q.Get("path")
	if path == "" {
		path = s.cfg.Workspace
	}
	root, err := s.resolve(path)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	recursive := q.Get("recursive") == "1" || q.Get("recursive") == "true"
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	defer watcher.Close()
	if err := addWatch(watcher, root, recursive); err != nil {
		writeError(w, fsStatus(err), err)
		return
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go func() { // detect client close
		defer cancel()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}()
	ping := time.NewTicker(30 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ping.C:
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)); err != nil {
				return
			}
		case ev, ok := <-watcher.Events:
			if !ok {
				return
			}
			if recursive && ev.Has(fsnotify.Create) {
				if fi, err := os.Stat(ev.Name); err == nil && fi.IsDir() {
					_ = addWatch(watcher, ev.Name, true)
				}
			}
			if err := conn.WriteJSON(FileEvent{Op: opName(ev.Op), Path: ev.Name, Time: time.Now()}); err != nil {
				return
			}
		case err, ok := <-watcher.Errors:
			if !ok {
				return
			}
			_ = conn.WriteJSON(map[string]string{"error": err.Error()})
		}
	}
}

func addWatch(w *fsnotify.Watcher, root string, recursive bool) error {
	if !recursive {
		return w.Add(root)
	}
	return filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if p == root {
				return err
			}
			return nil
		}
		if !d.IsDir() {
			return nil
		}
		switch d.Name() {
		case "node_modules", ".git", "__pycache__", ".venv":
			if p != root {
				return filepath.SkipDir
			}
		}
		return w.Add(p)
	})
}

func opName(op fsnotify.Op) string {
	switch {
	case op.Has(fsnotify.Create):
		return "create"
	case op.Has(fsnotify.Write):
		return "write"
	case op.Has(fsnotify.Remove):
		return "remove"
	case op.Has(fsnotify.Rename):
		return "rename"
	default:
		return "chmod"
	}
}
