-- Whether pausing keeps memory and processes (Docker freeze) or only the
-- disk (Kubernetes: the pod is deleted, state "hibernated").
ALTER TABLE nodes ADD COLUMN pause_keeps_memory boolean NOT NULL DEFAULT true;
