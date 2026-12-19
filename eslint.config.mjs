import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import prettierConfig from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

const tsFiles = ['backend/**/*.{ts,tsx}', 'frontend/**/*.{ts,tsx}'];

const eslintConfig = defineConfig([
  globalIgnores(['out/**', 'build/**', '**/dist/**', '**/generated/**', 'node_modules/**']),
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
