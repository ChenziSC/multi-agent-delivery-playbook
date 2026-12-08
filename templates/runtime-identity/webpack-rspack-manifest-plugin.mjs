/**
 * Webpack / Rspack Micro-Frontend Runtime Identity Manifest Plugin (zero external dependencies)
 *
 * Emits `/runtime-identity-manifest.json` alongside build output so L3 `readDeployments`
 * and Validator can verify exact commit + artifact_id for both host shell and dynamic sub-apps
 * (e.g. Module Federation / single-spa / qiankun micro-frontends).
 *
 * Usage in rspack.config.mjs / webpack.config.mjs:
 *   plugins: [
 *     new RuntimeIdentityManifestPlugin({
 *       applicationId: 'subapp-orders',
 *       repository: 'acme/web-monorepo',
 *       environment: process.env.PREVIEW_ENV || 'local',
 *       subapps: JSON.parse(process.env.MOUNTED_SUBAPPS_JSON || '[]'),
 *     }),
 *   ]
 */

import { execSync } from 'node:child_process';
import crypto from 'node:crypto';

function readGitMeta() {
  try {
    const commit = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
    const dirty = execSync('git status --porcelain', { encoding: 'utf8' }).trim().length > 0;
    return { commit, dirty };
  } catch {
    return { commit: '0'.repeat(40), dirty: true };
  }
}

export class RuntimeIdentityManifestPlugin {
  constructor({ applicationId, repository, environment = 'unknown', filename = 'runtime-identity-manifest.json', subapps = [] }) {
    this.options = { applicationId, repository, environment, filename, subapps };
  }

  apply(compiler) {
    const { applicationId, repository, environment, filename, subapps } = this.options;
    const pluginName = 'RuntimeIdentityManifestPlugin';

    compiler.hooks.thisCompilation.tap(pluginName, compilation => {
      const stage = compiler.webpack?.Compilation?.PROCESS_ASSETS_STAGE_SUMMARIZE ?? 1000;
      const hook = compilation.hooks.processAssets;
      if (!hook) return;

      hook.tap({ name: pluginName, stage }, assets => {
        const { commit, dirty } = readGitMeta();
        // Deterministic artifact_id derived from sorted emitted asset contents (reproducible across builds!)
        const hasher = crypto.createHash('sha256');
        hasher.update(`${applicationId}:${commit}`);
        for (const assetName of Object.keys(assets ?? {}).sort()) {
          if (assetName === filename) continue;
          const src = assets[assetName]?.source?.();
          hasher.update(`\0${assetName}\0`);
          if (src) hasher.update(typeof src === 'string' || Buffer.isBuffer(src) ? src : String(src));
        }
        const artifactId = `art_${hasher.digest('hex').slice(0, 12)}`;
        const manifest = {
          schema_version: '1.0',
          host: {
            application_id: applicationId,
            repository,
            commit,
            artifact_id: artifactId,
            environment,
            dirty,
            built_at: new Date().toISOString(),
          },
          subapps,
        };
        const content = JSON.stringify(manifest, null, 2) + '\n';
        const RawSource = compiler.webpack?.sources?.RawSource;
        const asset = RawSource ? new RawSource(content) : { source: () => content, size: () => Buffer.byteLength(content) };
        compilation.emitAsset(filename, asset);
      });
    });
  }
}
