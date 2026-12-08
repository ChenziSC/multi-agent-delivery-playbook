package runtimeidentity

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"time"
)

// RPCIdentity aligns 1:1 with specs/runtime-identity-spec.md for non-HTTP RPC services
// (gRPC / Thrift / internal RPC middlewares), emitting fresh observed_at & probe_id per call.
type RPCIdentity struct {
	SchemaVersion     string `json:"schema_version"`
	ApplicationID     string `json:"application_id"`
	Repository        string `json:"repository"`
	Commit            string `json:"commit"`
	ArtifactID        string `json:"artifact_id"`
	Environment       string `json:"environment"`
	Dirty             bool   `json:"dirty"`
	InstanceID        string `json:"instance_id"`
	ProcessGeneration string `json:"process_generation"`
	ObservedAt        string `json:"observed_at"`
	ProbeID           string `json:"probe_id,omitempty"`
}

// BuildRPCIdentity constructs the immutable process baseline populated via -ldflags at build time.
func BuildRPCIdentity(appID, repo, commit, artifactID string, dirty bool) RPCIdentity {
	env := os.Getenv("PREVIEW_ENV")
	if env == "" {
		env = "unknown"
	}
	host, _ := os.Hostname()
	if host == "" {
		host = "unknown-host"
	}
	return RPCIdentity{
		SchemaVersion:     "1.0",
		ApplicationID:     appID,
		Repository:        repo,
		Commit:            commit,
		ArtifactID:        artifactID,
		Environment:       env,
		Dirty:             dirty,
		InstanceID:        host,
		ProcessGeneration: fmt.Sprintf("pid-%d-%d", os.Getpid(), time.Now().Unix()),
	}
}

// EncodeHeader renders a fresh per-request Base64 JSON identity snapshot (anti-cache via observed_at + probe_id).
func (id RPCIdentity) EncodeHeader(probeID string) string {
	snap := id
	snap.ObservedAt = time.Now().UTC().Format(time.RFC3339)
	snap.ProbeID = probeID
	b, _ := json.Marshal(snap)
	return base64.StdEncoding.EncodeToString(b)
}

// MetadataGetter / MetadataSetter abstract framework-specific request/response metadata hooks.
type MetadataGetter func(ctx context.Context, key string) string
type MetadataSetter func(ctx context.Context, key, value string)

// WrapRPCHandler attaches a fresh X-Runtime-Identity snapshot (echoing x-runtime-probe-id) to every RPC call.
func WrapRPCHandler[Req any, Resp any](
	id RPCIdentity,
	getMetadata MetadataGetter,
	setMetadata MetadataSetter,
	next func(context.Context, Req) (Resp, error),
) func(context.Context, Req) (Resp, error) {
	return func(ctx context.Context, req Req) (Resp, error) {
		probeID := ""
		if getMetadata != nil {
			probeID = getMetadata(ctx, "x-runtime-probe-id")
		}
		if setMetadata != nil {
			setMetadata(ctx, "x-runtime-identity", id.EncodeHeader(probeID))
		}
		return next(ctx, req)
	}
}
