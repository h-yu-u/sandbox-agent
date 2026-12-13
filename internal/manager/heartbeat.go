package manager

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"
)

// NodeStatus is what a node reports to the control plane.
type NodeStatus struct {
	Name      string          `json:"name"`
	URL       string          `json:"url"` // where the gateway / control plane reach this node
	Capacity  int             `json:"capacity"`
	Runtimes  []string        `json:"runtimes"`
	Sandboxes []SandboxStatus `json:"sandboxes"`
	// PauseKeepsMemory is nil from nodes older than this field (Docker).
	PauseKeepsMemory *bool `json:"pause_keeps_memory,omitempty"`
}

// SandboxStatus is one sandbox in a heartbeat.
type SandboxStatus struct {
	ID    string `json:"id"`
	State string `json:"state"`
}

// HeartbeatConfig registers this node with a control plane.
type HeartbeatConfig struct {
	ControlPlaneURL string
	Secret          string // shared internal secret
	Name            string
	AdvertiseURL    string
	Capacity        int
	Interval        time.Duration
}

// Status builds the node's current status.
func (m *Manager) Status(ctx context.Context, hb HeartbeatConfig) (NodeStatus, error) {
	sbs, err := m.List(ctx)
	if err != nil {
		return NodeStatus{}, err
	}
	st := NodeStatus{Name: hb.Name, URL: hb.AdvertiseURL, Capacity: hb.Capacity, Runtimes: m.cfg.AllowRuntimes,
		Sandboxes: make([]SandboxStatus, 0, len(sbs))}
	keeps := m.b.PauseKeepsMemory()
	st.PauseKeepsMemory = &keeps
	for _, sb := range sbs {
		st.Sandboxes = append(st.Sandboxes, SandboxStatus{ID: sb.ID, State: sb.State})
	}
	return st, nil
}

// RunHeartbeat reports the node's status until ctx ends.
func (m *Manager) RunHeartbeat(ctx context.Context, hb HeartbeatConfig) {
	if hb.Interval == 0 {
		hb.Interval = 10 * time.Second
	}
	hc := &http.Client{Timeout: 10 * time.Second}
	failing := false
	send := func() error {
		st, err := m.Status(ctx, hb)
		if err != nil {
			return err
		}
		body, _ := json.Marshal(st)
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, hb.ControlPlaneURL+"/internal/nodes/heartbeat", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+hb.Secret)
		resp, err := hc.Do(req)
		if err != nil {
			return err
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return fmt.Errorf("control plane answered %s", resp.Status)
		}
		return nil
	}
	t := time.NewTicker(hb.Interval)
	defer t.Stop()
	for {
		if err := send(); err != nil {
			if !failing {
				m.log.Warn("heartbeat failed", "err", err)
			}
			failing = true
		} else if failing {
			m.log.Info("heartbeat ok again")
			failing = false
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
