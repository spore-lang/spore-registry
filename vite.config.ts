import preset from '@cloudflare/oxlint-config/vite-plus';
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [cloudflare()],
  lint: {
    extends: [preset],
    env: preset.env,
    ignorePatterns: preset.ignorePatterns,
  },
});
