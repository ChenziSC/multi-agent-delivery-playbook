package runtimeidentity

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"time"
)

// RPCIdentity carries zero-secret build/process identity for non-HTTP RPC services
// (gRPC / Thrift / internal RPC frameworks) via response metadata headers or a dedicated Health/Ping RPC.
type RPCIdentity struct {
	SchemaVersion string `json:"schema_version"`
	ApplicationID string `json:"application_id"`
	Repository    string `json:"repository"`
	Commit        string `json:"commit"`
	ArtifactID    string `json:"artifact_id"`
	Environment   string `json:"environment"`
	Dirty         bool   `json:"dirty"`
	StartedAt     string `json:"started_at"`
}

// BuildRPCIdentity constructs an immutable identity snapshot populated via -ldflags at build time.
func BuildRPCIdentity(appID, repo, commit, artifactID string, dirty bool) RPCIdentity {
	env := os.Getenv("PREVIEW_ENV")
	if env == "" {
		env = "unknown"
	}
	return RPCIdentity{
		SchemaVersion: "1.0",
		ApplicationID: appID,
		Repository:    repo,
		Commit:        commit,
		ArtifactID:    artifactID,
		Environment:   env,
		Dirty:         dirty,
		StartedAt:     time.Now().UTC().Format(time.RFC3339),
	}
}

// EncodeHeader encodes RPCIdentity as Base64 JSON for attachment to RPC response metadata
// (`X-Runtime-Identity`) or API-gateway passthrough headers.
func (id RPCIdentity) EncodeHeader() string {
	b, _ := json.Marshal(id)
	return base64.StdEncoding.EncodeToString(b)
}

// MetadataSetter abstracts framework-specific response trailer/header setters
// (e.g. gRPC metadata.SetHeader or Thrift/RPC response context).
type MetadataSetter func(ctx context.Context, key, value string)

// WrapRPCHandler attaches X-Runtime-Identity to every RPC response without exposing secrets.
func WrapRPCHandler[Req any, Resp any](
	id RPCIdentity,
	setMetadata MetadataSetter,
	next func(context.Context, Req) (Resp, error),
) func(context.Context, Req) (Resp, error) {
	encoded := id.EncodeHeader()
	return func(ctx context.Context, req Req) (Resp, error) {
		if setMetadata != nil {
			setMetadata(ctx, "x-runtime-identity", encoded)
		}
		return next(ctx, req)
	}
}
