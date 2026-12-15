import { defineConfig } from './packages/plugins-config/src/config.ts';

export default defineConfig({
  extends: ['@hydrahost/preset-recommended'],
  plugins: [{ package: '@example/hydraos-plugin-foo', enabled: true, settings: {} }],
  grants: { foo: ['csp:https://cdn.example.com'] },
});
