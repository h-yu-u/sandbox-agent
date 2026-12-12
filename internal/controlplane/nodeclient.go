package controlplane

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// nodeClient calls a node's (sandbox-manager's) API with the internal secret.
type nodeClient struct {
	secret string
	hc     *http.Client
}

// nodeSandbox is the subset of the node's sandbox view we need.
type nodeSandbox struct {
	ID      string `json:"id"`
	State   string `json:"state"`
	Image   string `json:"image"`
	Runtime string `json:"runtime"`
}

type nodeCreateRequest struct {
	ID          string            `json:"id"`
	Image       string            `json:"image,omitempty"`
	Runtime     string            `json:"runtime,omitempty"`
	MemoryMB    int               `json:"memory_mb,omitempty"`
	CPUs        float64           `json:"cpus,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	Metadata    map[string]string `json:"metadata,omitempty"`
	IdleTimeout int               `json:"idle_timeout_s,omitempty"`
}

var errNodeNotFound = errors.New("sandbox not found on node")

func (c *nodeClient) do(ctx context.Context, method, url string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, _ := json.Marshal(in)
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.secret)
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return errNodeNotFound
	}
	if resp.StatusCode >= 300 {
		var e struct {
			Error string `json:"error"`
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		if json.Unmarshal(b, &e) != nil || e.Error == "" {
			e.Error = strings.TrimSpace(string(b))
		}
		return fmt.Errorf("node: %s (HTTP %d)", e.Error, resp.StatusCode)
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

func (c *nodeClient) create(ctx context.Context, nodeURL string, req nodeCreateRequest) (nodeSandbox, error) {
	var out nodeSandbox
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	err := c.do(ctx, http.MethodPost, nodeURL+"/v1/sandboxes", req, &out)
	return out, err
}

func (c *nodeClient) action(ctx context.Context, nodeURL, id, action string) (nodeSandbox, error) {
	var out nodeSandbox
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	err := c.do(ctx, http.MethodPost, nodeURL+"/v1/sandboxes/"+id+"/"+action, nil, &out)
	return out, err
}

func (c *nodeClient) delete(ctx context.Context, nodeURL, id string) error {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	err := c.do(ctx, http.MethodDelete, nodeURL+"/v1/sandboxes/"+id, nil, nil)
	if errors.Is(err, errNodeNotFound) {
		return nil
	}
	return err
}
