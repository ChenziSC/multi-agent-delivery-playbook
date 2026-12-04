// Minimal Go HTTP Runtime Identity Probe (X-Runtime-Identity v1.0)
// Inject build metadata via -ldflags at build time:
//   go build -ldflags "-X main.BuildCommit=$(git rev-parse HEAD) -X main.BuildArtifact=img-sha -X main.BuildDirty=false"

package runtimeidentity

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"time"
)

type Payload struct {
	SchemaVersion     string `json:"schema_version"`
	Commit            string `json:"commit"`
	ApplicationID     string `json:"application_id"`
	Environment       string `json:"environment"`
	InstanceID        string `json:"instance_id"`
	ProcessGeneration string `json:"process_generation"`
	ArtifactID        string `json:"artifact_id"`
	ObservedAt        string `json:"observed_at"`
	RequestID         string `json:"request_id,omitempty"`
	ProbeID           string `json:"probe_id,omitempty"`
	Dirty             bool   `json:"dirty"`
}

type Config struct {
	ApplicationID string
	Environment   string
	Commit        string
	ArtifactID    string
	Dirty         bool
	Enabled       bool // Set true only in preview/staging or authorized probe mode
}

func NewHandler(cfg Config) func(http.Handler) http.Handler {
	hostname, _ := os.Hostname()
	generation := fmt.Sprintf("gen-%d-pid%d", time.Now().UTC().Unix(), os.Getpid())

	buildPayload := func(r *http.Request) []byte {
		p := Payload{
			SchemaVersion:     "1.0",
			Commit:            cfg.Commit,
			ApplicationID:     cfg.ApplicationID,
			Environment:       cfg.Environment,
			InstanceID:        hostname,
			ProcessGeneration: generation,
			ArtifactID:        cfg.ArtifactID,
			ObservedAt:        time.Now().UTC().Format(time.RFC3339Nano),
			RequestID:         r.Header.Get("X-Request-Id"),
			ProbeID:           r.Header.Get("X-Runtime-Probe-Id"),
			Dirty:             cfg.Dirty,
		}
		raw, _ := json.Marshal(p)
		return raw
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if cfg.Enabled {
				raw := buildPayload(r)
				w.Header().Set("X-Runtime-Identity", string(raw))
				if r.URL.Path == "/_runtime/identity" {
					w.Header().Set("Content-Type", "application/json; charset=utf-8")
					w.Header().Set("Cache-Control", "no-store")
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write(raw)
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}
