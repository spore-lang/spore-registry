import { bindings, defineConfig, exports } from 'cf/config';

export default defineConfig(({ isPreview }) => {
  if (isPreview) {
    throw new Error('Previews must not bind the publication runner');
  }
  return {
    worker: {
      name: 'spore-registry',
      entrypoint: './worker.mjs',
      compatibilityDate: '2026-11-20',
      domains: ['registry.spore-lang.dev'],
      workersDev: false,
      previewUrls: false,
      env: {
        RUNNER: bindings.worker({ worker: 'spore-registry-runner' }),
      },
      exports: {
        Submission: exports.durableObject({ storage: 'sqlite' }),
      },
    },
  };
});
