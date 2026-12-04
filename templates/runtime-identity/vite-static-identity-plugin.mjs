/**
 * Minimal Vite Build Plugin for Static SPA Runtime Identity Injection
 *
 * Injects <script type="application/json" id="runtime-static-identity"> into index.html
 * at build time so L3 readPreview and Validator can verify exact commit & artifact on CDN/Vercel.
 */

import { execSync } from 'node:child_process';

function readGit(cmd, fallback) {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return fallback;
  }
}

export function runtimeStaticIdentityPlugin(options = {}) {
  const applicationId = options.applicationId ?? process.env.APP_ID ?? 'web-portal';
  const environment = options.environment ?? process.env.PREVIEW_ENV ?? 'preview';
  const artifactId = options.artifactId ?? process.env.BUILD_ARTIFACT_ID ?? `build-${Date.now()}`;

  return {
    name: 'runtime-static-identity-plugin',
    transformIndexHtml(html) {
      const commit = options.commit ?? process.env.BUILD_COMMIT ?? readGit('git rev-parse HEAD', 'unknown');
      const dirtyStatus = readGit('git status --porcelain', '');
      const dirty = options.dirty ?? dirtyStatus.length > 0;

      const payload = {
        schema_version: '1.0',
        commit,
        application_id: applicationId,
        environment,
        instance_id: 'static-edge',
        process_generation: `build-${Math.floor(Date.now() / 1000)}`,
        artifact_id: artifactId,
        observed_at: new Date().toISOString(),
        dirty,
      };

      const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
      const tag = `<script type="application/json" id="runtime-static-identity">${safeJson}</script>`;
      return html.replace('</head>', `  ${tag}\n</head>`);
    },
  };
}
