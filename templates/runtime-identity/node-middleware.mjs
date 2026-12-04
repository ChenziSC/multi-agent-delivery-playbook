/**
 * Minimal Node.js / Express / Connect Runtime Identity Middleware (X-Runtime-Identity v1.0)
 *
 * Pass build metadata via CI/container env vars:
 *   BUILD_COMMIT, BUILD_ARTIFACT_ID, BUILD_DIRTY, APP_ID, PREVIEW_ENV, ENABLE_RUNTIME_IDENTITY=1
 */

import os from 'node:os';

const PROCESS_GENERATION = `gen-${Math.floor(Date.now() / 1000)}-pid${process.pid}`;

export function createRuntimeIdentityMiddleware(options = {}) {
  const enabled = options.enabled ?? process.env.ENABLE_RUNTIME_IDENTITY === '1';
  const staticFields = {
    schema_version: '1.0',
    commit: options.commit ?? process.env.BUILD_COMMIT ?? 'unknown',
    application_id: options.applicationId ?? process.env.APP_ID ?? 'unknown-app',
    environment: options.environment ?? process.env.PREVIEW_ENV ?? 'local',
    instance_id: options.instanceId ?? process.env.HOSTNAME ?? os.hostname(),
    process_generation: PROCESS_GENERATION,
    artifact_id: options.artifactId ?? process.env.BUILD_ARTIFACT_ID ?? 'unknown-artifact',
    dirty: options.dirty ?? process.env.BUILD_DIRTY === 'true',
  };

  return function runtimeIdentityMiddleware(req, res, next) {
    if (!enabled) return next();

    const payload = {
      ...staticFields,
      observed_at: new Date().toISOString(),
      ...(req.headers['x-request-id'] ? { request_id: String(req.headers['x-request-id']) } : {}),
      ...(req.headers['x-runtime-probe-id']
        ? { probe_id: String(req.headers['x-runtime-probe-id']) }
        : {}),
    };

    const serialized = JSON.stringify(payload);
    res.setHeader('X-Runtime-Identity', serialized);

    if (req.path === '/_runtime/identity' || req.url?.startsWith('/_runtime/identity')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 200;
      res.end(serialized);
      return;
    }

    return next();
  };
}
