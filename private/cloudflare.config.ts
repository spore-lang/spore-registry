import { bindings, defineConfig } from 'cf/config';

export default defineConfig(({ isPreview, mode }) => {
  if (isPreview) { throw new Error('Private registry runner has no previews'); }
  return {
    worker: {
      name: 'spore-registry-runner', entrypoint: './worker.mjs',
      compatibilityDate: '2026-12-17', workersDev: false, previewUrls: false,
      env: mode === 'publish' ? {
        WRITER_KEY: bindings.secret(), WRITES: bindings.text('enabled'),
        REQUESTS: bindings.rateLimit({ namespace: '6412615', simple: { limit: 12, period: 60 } }),
      } : { WRITES: bindings.text('paused') },
    },
  };
});
