import { bindings, defineConfig, defineContainer, exports } from 'cf/config';

const verifier = defineContainer({
  name: 'spore-registry-verifier',
  schedulingPolicy: 'durable-object',
  images: { verifier: { dockerfile: './Dockerfile', buildContext: '..' } },
  ssh: { enabled: false },
  observability: { enabled: false },
});

export default defineConfig(({ isPreview, mode }) => {
  if (isPreview) {
    throw new Error('The private publication runner has no previews');
  }
  return {
    worker: {
      name: 'spore-registry-runner',
      entrypoint: './worker.mjs',
      compatibilityDate: '2026-12-17',
      workersDev: false,
      previewUrls: false,
      env: {
        WRITES: bindings.text(mode === 'publish' ? 'enabled' : 'paused'),
        ...(mode === 'publish' ? { WRITER_KEY: bindings.secret() } : null),
      },
      exports: {
        Runner: exports.durableObject({ storage: 'sqlite', container: verifier }),
      },
    },
    containers: [verifier],
  };
});
