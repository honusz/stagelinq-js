// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    plugins: { boundaries },
    settings: {
      'boundaries/elements': [
        { type: 'core', pattern: 'src/core/**' },
        { type: 'service', pattern: 'src/services/*/**', capture: ['service'] },
        { type: 'root', pattern: 'src/*.ts', mode: 'file' },
      ],
    },
    rules: {
      // The whole point of this boundary: services are self-contained. A
      // service may depend on core (the shared codec/discovery/connection
      // primitives), but never reach into another service's internals.
      // Core must never depend on any service. This is what keeps StateMap,
      // FileTransfer, etc. independently understandable and removable.
      'boundaries/element-types': [
        'error',
        {
          default: 'disallow',
          rules: [
            { from: 'core', allow: ['core'] },
            {
              from: 'service',
              allow: ['core', ['service', { service: '${from.service}' }]],
            },
            { from: 'root', allow: ['core', 'service'] },
          ],
        },
      ],
    },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      // Tests are allowed to reach across boundaries to set up fixtures
      // (e.g. a mock-peer harness used by multiple service test suites).
      'boundaries/element-types': 'off',
    },
  },
);
