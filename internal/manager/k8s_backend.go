package manager

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/kube"
)

// K8sConfig configures the Kubernetes backend.
type K8sConfig struct {
	Namespace     string            // where sandbox pods live (default "sandboxes")
	RuntimeClass  map[string]string // sandbox runtime -> RuntimeClass name ("" = cluster default); e.g. runsc -> gvisor
	StorageClass  string            // for workspace volumes ("" = cluster default)
	WorkspaceSize string            // default "10Gi"
	PullPolicy    string            // default IfNotPresent
	NodeSelector  map[string]string
	SandboxdPort  int // default 49983
}

// k8sBackend runs each sandbox as a Pod with a PersistentVolumeClaim for
// /workspace and a Secret holding its token and spec. The Secret is the
// record: pausing deletes the pod (the workspace stays) and resuming
// recreates it from the stored spec.
type k8sBackend struct {
	cfg  Config
	kcfg K8sConfig
	c    *kube.Client

	mu    sync.Mutex
	specs map[string]storedSpec // cache of Secret contents
}

// NewK8sBackend returns a Backend on a Kubernetes cluster.
func NewK8sBackend(cfg Config, kcfg K8sConfig, c *kube.Client) Backend {
	cfg.setDefaults()
	if kcfg.Namespace == "" {
		kcfg.Namespace = "sandboxes"
	}
	if kcfg.WorkspaceSize == "" {
		kcfg.WorkspaceSize = "10Gi"
	}
	if kcfg.PullPolicy == "" {
		kcfg.PullPolicy = "IfNotPresent"
	}
	if kcfg.SandboxdPort == 0 {
		kcfg.SandboxdPort = 49983
	}
	return &k8sBackend{cfg: cfg, kcfg: kcfg, c: c, specs: map[string]storedSpec{}}
}

// storedSpec is kept in the sandbox's Secret.
type storedSpec struct {
	Spec
	CreatedAt time.Time `json:"created_at"`
}

const (
	k8sManagedLabel = "sandbox-agent/managed"
	k8sIDLabel      = "sandbox-agent/id"
)

func podName(id string) string    { return "sandbox-" + id }
func secretName(id string) string { return "sandbox-" + id }
func pvcName(id string) string    { return "sandbox-" + id + "-workspace" }

func (b *k8sBackend) Name() string { return "kubernetes" }

// PauseKeepsMemory: no. Kubernetes cannot freeze a pod, so pause deletes it.
func (b *k8sBackend) PauseKeepsMemory() bool { return false }

func (b *k8sBackend) path(resource, name string, sel map[string]string) string {
	return kube.Path(b.kcfg.Namespace, resource, name, sel)
}

func (b *k8sBackend) Check(ctx context.Context) error {
	var l kube.PodList
	if err := b.c.Do(ctx, "GET", b.path("pods", "", map[string]string{k8sManagedLabel: "true"}), nil, &l); err != nil {
		return fmt.Errorf("kubernetes API (namespace %s): %w", b.kcfg.Namespace, err)
	}
	return nil
}

func (b *k8sBackend) labels(id string) map[string]string {
	return map[string]string{k8sManagedLabel: "true", k8sIDLabel: id}
}

func (b *k8sBackend) Create(ctx context.Context, sp Spec) (*Sandbox, error) {
	st := storedSpec{Spec: sp, CreatedAt: time.Now().UTC()}
	raw, _ := json.Marshal(st)
	sec := kube.Secret{APIVersion: "v1", Kind: "Secret", Type: "Opaque",
		Metadata: kube.ObjectMeta{Name: secretName(sp.ID), Labels: b.labels(sp.ID)},
		Data:     map[string][]byte{"token": []byte(sp.Token), "spec": raw}}
	if err := b.c.Do(ctx, "POST", b.path("secrets", "", nil), sec, nil); err != nil {
		return nil, fmt.Errorf("create secret: %w", err)
	}
	pvc := kube.PVC{APIVersion: "v1", Kind: "PersistentVolumeClaim",
		Metadata: kube.ObjectMeta{Name: pvcName(sp.ID), Labels: b.labels(sp.ID)},
		Spec: kube.PVCSpec{AccessModes: []string{"ReadWriteOnce"},
			Resources: kube.ResourceRequirements{Requests: map[string]string{"storage": b.kcfg.WorkspaceSize}}}}
	if b.kcfg.StorageClass != "" {
		pvc.Spec.StorageClassName = &b.kcfg.StorageClass
	}
	cleanup := func() {
		bg := context.WithoutCancel(ctx)
		_ = b.c.Do(bg, "DELETE", b.path("persistentvolumeclaims", pvcName(sp.ID), nil), nil, nil)
		_ = b.c.Do(bg, "DELETE", b.path("secrets", secretName(sp.ID), nil), nil, nil)
	}
	if err := b.c.Do(ctx, "POST", b.path("persistentvolumeclaims", "", nil), pvc, nil); err != nil {
		cleanup()
		return nil, fmt.Errorf("create workspace volume: %w", err)
	}
	b.mu.Lock()
	b.specs[sp.ID] = st
	b.mu.Unlock()
	if err := b.createPod(ctx, st); err != nil {
		cleanup()
		return nil, err
	}
	return b.Get(ctx, sp.ID)
}

func (b *k8sBackend) createPod(ctx context.Context, st storedSpec) error {
	sp := st.Spec
	f, t := false, true
	grace := int64(5)
	env := []kube.EnvVar{{Name: "SANDBOXD_TOKEN", ValueFrom: map[string]any{
		"secretKeyRef": map[string]any{"name": secretName(sp.ID), "key": "token"}}}}
	for _, kv := range sp.Env {
		k, v, _ := strings.Cut(kv, "=")
		if k == "SANDBOXD_TOKEN" {
			continue // from the Secret, not in the pod spec
		}
		env = append(env, kube.EnvVar{Name: k, Value: v})
	}
	caps := make([]any, len(sandboxCaps))
	for i, c := range sandboxCaps {
		caps[i] = c
	}
	pod := kube.Pod{APIVersion: "v1", Kind: "Pod",
		Metadata: kube.ObjectMeta{Name: podName(sp.ID), Labels: b.labels(sp.ID)},
		Spec: kube.PodSpec{
			Hostname: "sandbox", RestartPolicy: "Always", TerminationGracePeriod: &grace,
			// The sandbox never talks to the Kubernetes API.
			AutomountServiceAccountToken: &f, EnableServiceLinks: &f,
			NodeSelector: b.kcfg.NodeSelector,
			Containers: []kube.Container{{
				Name: "sandbox", Image: sp.Image, ImagePullPolicy: b.kcfg.PullPolicy, Env: env,
				Ports: []map[string]any{{"containerPort": b.kcfg.SandboxdPort, "name": "sandboxd"}},
				Resources: kube.ResourceRequirements{
					Limits:   map[string]string{"memory": fmt.Sprintf("%dMi", sp.MemoryMB), "cpu": strconv.FormatFloat(sp.CPUs, 'f', -1, 64)},
					Requests: map[string]string{"memory": fmt.Sprintf("%dMi", sp.MemoryMB/4), "cpu": strconv.FormatFloat(sp.CPUs/4, 'f', 3, 64)},
				},
				// sudo works inside (supervisord, apt); the runtime class
				// (gVisor / Kata) is the boundary.
				SecurityContext: map[string]any{"allowPrivilegeEscalation": t, "privileged": f,
					"capabilities": map[string]any{"drop": []any{"ALL"}, "add": caps}},
				VolumeMounts: []map[string]any{{"name": "workspace", "mountPath": "/workspace"}, {"name": "dshm", "mountPath": "/dev/shm"}},
				ReadinessProbe: map[string]any{"httpGet": map[string]any{"path": "/health", "port": b.kcfg.SandboxdPort},
					"periodSeconds": 2, "failureThreshold": 3},
			}},
			Volumes: []map[string]any{
				{"name": "workspace", "persistentVolumeClaim": map[string]any{"claimName": pvcName(sp.ID)}},
				{"name": "dshm", "emptyDir": map[string]any{"medium": "Memory", "sizeLimit": fmt.Sprintf("%dMi", b.cfg.ShmMB)}},
			},
		}}
	if rc, ok := b.kcfg.RuntimeClass[sp.Runtime]; ok && rc != "" {
		pod.Spec.RuntimeClassName = &rc
	}
	if err := b.c.Do(ctx, "POST", b.path("pods", "", nil), pod, nil); err != nil && !kube.IsConflict(err) {
		return fmt.Errorf("create pod: %w", err)
	}
	return nil
}

func (b *k8sBackend) spec(ctx context.Context, id string) (storedSpec, error) {
	b.mu.Lock()
	st, ok := b.specs[id]
	b.mu.Unlock()
	if ok {
		return st, nil
	}
	var sec kube.Secret
	if err := b.c.Do(ctx, "GET", b.path("secrets", secretName(id), nil), nil, &sec); err != nil {
		if kube.IsNotFound(err) {
			return st, ErrNotFound
		}
		return st, err
	}
	if sec.Metadata.Labels[k8sManagedLabel] != "true" {
		return st, ErrNotFound
	}
	if err := json.Unmarshal(sec.Data["spec"], &st); err != nil {
		return st, fmt.Errorf("sandbox %s: corrupt spec: %w", id, err)
	}
	b.mu.Lock()
	b.specs[id] = st
	b.mu.Unlock()
	return st, nil
}

func (b *k8sBackend) toSandbox(st storedSpec, pod *kube.Pod) *Sandbox {
	sb := &Sandbox{ID: st.ID, Image: st.Image, Runtime: st.Runtime, CreatedAt: st.CreatedAt, IdleTimeout: st.IdleTimeout,
		OnIdle: st.OnIdle, Metadata: st.Metadata, Token: st.Token, State: "hibernated"}
	if pod == nil {
		return sb // no pod: hibernated (workspace kept, processes gone)
	}
	sb.ref = pod.Metadata.Name
	switch {
	case pod.Metadata.DeletionTimestamp != nil:
		sb.State = "hibernated"
	case pod.Status.Phase == "Running" && pod.Ready():
		sb.State = "running"
	case pod.Status.Phase == "Pending" || pod.Status.Phase == "Running":
		sb.State = "starting"
	default:
		sb.State = "stopped"
	}
	if pod.Status.PodIP != "" && pod.Metadata.DeletionTimestamp == nil {
		sb.SandboxdURL = "http://" + net.JoinHostPort(pod.Status.PodIP, strconv.Itoa(b.kcfg.SandboxdPort))
	}
	return sb
}

func (b *k8sBackend) Get(ctx context.Context, id string) (*Sandbox, error) {
	st, err := b.spec(ctx, id)
	if err != nil {
		return nil, err
	}
	var pod kube.Pod
	if err := b.c.Do(ctx, "GET", b.path("pods", podName(id), nil), nil, &pod); err != nil {
		if kube.IsNotFound(err) {
			return b.toSandbox(st, nil), nil
		}
		return nil, err
	}
	return b.toSandbox(st, &pod), nil
}

func (b *k8sBackend) List(ctx context.Context) ([]*Sandbox, error) {
	sel := map[string]string{k8sManagedLabel: "true"}
	var secs kube.SecretList
	if err := b.c.Do(ctx, "GET", b.path("secrets", "", sel), nil, &secs); err != nil {
		return nil, err
	}
	var pods kube.PodList
	if err := b.c.Do(ctx, "GET", b.path("pods", "", sel), nil, &pods); err != nil {
		return nil, err
	}
	byID := map[string]*kube.Pod{}
	for i := range pods.Items {
		byID[pods.Items[i].Metadata.Labels[k8sIDLabel]] = &pods.Items[i]
	}
	out := make([]*Sandbox, 0, len(secs.Items))
	for _, sec := range secs.Items {
		var st storedSpec
		if json.Unmarshal(sec.Data["spec"], &st) != nil || st.ID == "" {
			continue
		}
		b.mu.Lock()
		b.specs[st.ID] = st
		b.mu.Unlock()
		out = append(out, b.toSandbox(st, byID[st.ID]))
	}
	return out, nil
}

func (b *k8sBackend) deletePod(ctx context.Context, id string) error {
	err := b.c.Do(ctx, "DELETE", b.path("pods", podName(id), nil), map[string]any{"gracePeriodSeconds": 2}, nil)
	if err != nil && !kube.IsNotFound(err) {
		return err
	}
	return nil
}

func (b *k8sBackend) Delete(ctx context.Context, id string, keepWorkspace bool) error {
	_, specErr := b.spec(ctx, id)
	if specErr != nil && !errors.Is(specErr, ErrNotFound) {
		return specErr
	}
	if err := b.deletePod(ctx, id); err != nil {
		return err
	}
	if !keepWorkspace {
		err := b.c.Do(ctx, "DELETE", b.path("persistentvolumeclaims", pvcName(id), nil), nil, nil)
		if err != nil && !kube.IsNotFound(err) {
			return err
		}
		if err == nil && errors.Is(specErr, ErrNotFound) {
			return nil // only the workspace was left
		}
	}
	if errors.Is(specErr, ErrNotFound) {
		return ErrNotFound
	}
	if err := b.c.Do(ctx, "DELETE", b.path("secrets", secretName(id), nil), nil, nil); err != nil && !kube.IsNotFound(err) {
		return err
	}
	b.mu.Lock()
	delete(b.specs, id)
	b.mu.Unlock()
	return nil
}

// Pause deletes the pod; processes stop, the workspace stays. (Kubernetes
// cannot freeze a pod; with a checkpoint-capable runtime this is where a
// memory snapshot would go, see docs/kubernetes.md.)
func (b *k8sBackend) Pause(ctx context.Context, id string) error {
	if _, err := b.spec(ctx, id); err != nil {
		return err
	}
	return b.deletePod(ctx, id)
}

func (b *k8sBackend) Resume(ctx context.Context, id string) error {
	st, err := b.spec(ctx, id)
	if err != nil {
		return err
	}
	// A pod still terminating from the pause must be gone before the new
	// one (same name) can be created.
	deadline := time.Now().Add(60 * time.Second)
	for {
		var pod kube.Pod
		err := b.c.Do(ctx, "GET", b.path("pods", podName(id), nil), nil, &pod)
		if kube.IsNotFound(err) {
			break
		}
		if err == nil && pod.Metadata.DeletionTimestamp == nil {
			return nil // already there
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("sandbox %s: old pod did not terminate", id)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(300 * time.Millisecond):
		}
	}
	return b.createPod(ctx, st)
}
