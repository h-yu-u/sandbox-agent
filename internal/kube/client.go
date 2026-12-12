// Package kube is a minimal Kubernetes REST client: just enough for the
// sandbox backend (pods, secrets, persistent volume claims), without
// client-go.
package kube

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

const saDir = "/var/run/secrets/kubernetes.io/serviceaccount"

// Client talks to one API server.
type Client struct {
	Host      string // https://10.0.0.1:443, or http://127.0.0.1:8001 (kubectl proxy)
	TokenFile string // re-read on every request (bound tokens rotate)
	HTTP      *http.Client
}

// InCluster uses the pod's service account.
func InCluster() (*Client, error) {
	host, port := os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT")
	if host == "" {
		return nil, errors.New("not running in a cluster (KUBERNETES_SERVICE_HOST unset); pass an API URL such as http://127.0.0.1:8001 from `kubectl proxy`")
	}
	ca, err := os.ReadFile(saDir + "/ca.crt")
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(ca)
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	return &Client{Host: "https://" + strings.Trim(host, "[]") + ":" + port, TokenFile: saDir + "/token",
		HTTP: &http.Client{Transport: tr, Timeout: 30 * time.Second}}, nil
}

// New returns a client for host without authentication (kubectl proxy).
func New(host string) *Client {
	return &Client{Host: strings.TrimRight(host, "/"), HTTP: &http.Client{Timeout: 30 * time.Second}}
}

// StatusError is a non-2xx answer.
type StatusError struct {
	Code    int
	Reason  string
	Message string
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("kubernetes: %d %s: %s", e.Code, e.Reason, e.Message)
}

func IsNotFound(err error) bool {
	var se *StatusError
	return errors.As(err, &se) && se.Code == http.StatusNotFound
}

func IsConflict(err error) bool {
	var se *StatusError
	return errors.As(err, &se) && se.Code == http.StatusConflict
}

// Do sends a JSON request; out may be nil.
func (c *Client) Do(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.Host+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.TokenFile != "" {
		tok, err := os.ReadFile(c.TokenFile)
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(tok)))
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		var st struct {
			Reason  string `json:"reason"`
			Message string `json:"message"`
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		_ = json.Unmarshal(b, &st)
		if st.Message == "" {
			st.Message = strings.TrimSpace(string(b))
		}
		return &StatusError{Code: resp.StatusCode, Reason: st.Reason, Message: st.Message}
	}
	if out == nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// Path builds /api/v1/namespaces/{ns}/{resource}[/{name}][?labelSelector=].
func Path(ns, resource, name string, selector map[string]string) string {
	p := "/api/v1/namespaces/" + url.PathEscape(ns) + "/" + resource
	if name != "" {
		p += "/" + url.PathEscape(name)
	}
	if len(selector) > 0 {
		parts := make([]string, 0, len(selector))
		for k, v := range selector {
			parts = append(parts, k+"="+v)
		}
		p += "?labelSelector=" + url.QueryEscape(strings.Join(parts, ","))
	}
	return p
}

// ---- the few object shapes we use ----

type ObjectMeta struct {
	Name              string            `json:"name,omitempty"`
	Namespace         string            `json:"namespace,omitempty"`
	Labels            map[string]string `json:"labels,omitempty"`
	Annotations       map[string]string `json:"annotations,omitempty"`
	CreationTimestamp *time.Time        `json:"creationTimestamp,omitempty"`
	DeletionTimestamp *time.Time        `json:"deletionTimestamp,omitempty"`
}

type Secret struct {
	APIVersion string            `json:"apiVersion"`
	Kind       string            `json:"kind"`
	Metadata   ObjectMeta        `json:"metadata"`
	Type       string            `json:"type,omitempty"`
	Data       map[string][]byte `json:"data,omitempty"` // base64 on the wire, like the API
}

type SecretList struct {
	Items []Secret `json:"items"`
}

type PVC struct {
	APIVersion string     `json:"apiVersion"`
	Kind       string     `json:"kind"`
	Metadata   ObjectMeta `json:"metadata"`
	Spec       PVCSpec    `json:"spec"`
}

type PVCSpec struct {
	AccessModes      []string             `json:"accessModes"`
	StorageClassName *string              `json:"storageClassName,omitempty"`
	Resources        ResourceRequirements `json:"resources"`
}

type ResourceRequirements struct {
	Requests map[string]string `json:"requests,omitempty"`
	Limits   map[string]string `json:"limits,omitempty"`
}

type Pod struct {
	APIVersion string     `json:"apiVersion"`
	Kind       string     `json:"kind"`
	Metadata   ObjectMeta `json:"metadata"`
	Spec       PodSpec    `json:"spec"`
	Status     PodStatus  `json:"status,omitempty"`
}

type PodList struct {
	Items []Pod `json:"items"`
}

type PodSpec struct {
	RuntimeClassName             *string           `json:"runtimeClassName,omitempty"`
	Hostname                     string            `json:"hostname,omitempty"`
	RestartPolicy                string            `json:"restartPolicy,omitempty"`
	AutomountServiceAccountToken *bool             `json:"automountServiceAccountToken,omitempty"`
	EnableServiceLinks           *bool             `json:"enableServiceLinks,omitempty"`
	NodeSelector                 map[string]string `json:"nodeSelector,omitempty"`
	Tolerations                  []map[string]any  `json:"tolerations,omitempty"`
	TerminationGracePeriod       *int64            `json:"terminationGracePeriodSeconds,omitempty"`
	Containers                   []Container       `json:"containers"`
	Volumes                      []map[string]any  `json:"volumes,omitempty"`
}

type Container struct {
	Name            string               `json:"name"`
	Image           string               `json:"image"`
	ImagePullPolicy string               `json:"imagePullPolicy,omitempty"`
	Env             []EnvVar             `json:"env,omitempty"`
	Ports           []map[string]any     `json:"ports,omitempty"`
	Resources       ResourceRequirements `json:"resources"`
	SecurityContext map[string]any       `json:"securityContext,omitempty"`
	VolumeMounts    []map[string]any     `json:"volumeMounts,omitempty"`
	ReadinessProbe  map[string]any       `json:"readinessProbe,omitempty"`
}

type EnvVar struct {
	Name      string         `json:"name"`
	Value     string         `json:"value,omitempty"`
	ValueFrom map[string]any `json:"valueFrom,omitempty"`
}

type PodStatus struct {
	Phase      string `json:"phase,omitempty"`
	PodIP      string `json:"podIP,omitempty"`
	Conditions []struct {
		Type   string `json:"type"`
		Status string `json:"status"`
	} `json:"conditions,omitempty"`
}

// Ready reports the pod's Ready condition.
func (p *Pod) Ready() bool {
	for _, c := range p.Status.Conditions {
		if c.Type == "Ready" {
			return c.Status == "True"
		}
	}
	return false
}
