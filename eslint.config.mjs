import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import prettierConfig from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

const legacyFiles = ['app/**/*.{js,jsx,mjs}', 'components/**/*.{js,jsx,mjs}', 'lib/**/*.{js,jsx,mjs}'];
const tsFiles = ['backend/**/*.{ts,tsx}', 'frontend/**/*.{ts,tsx}'];

const legacyNextConfigs = nextVitals
  .filter((config) => config.name !== 'next/typescript' && !config.ignores)
  .map((config) => ({
    ...config,
    files: legacyFiles,
  }));

const eslintConfig = defineConfig([
  globalIgnores([
    '.next/**',
    'out/**',
    'build/**',
    '**/dist/**',
    '**/generated/**',
    'next-env.d.ts',
    'node_modules/**',
  ]),
  ...legacyNextConfigs,
  {
    files: tsFiles,
    extends: [js.configs.recommended, tseslint.configs.strict],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    files: ['backend/**/*.{ts,tsx}'],
    rules: {
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  prettierConfig,
]);

export default eslintConfig;
