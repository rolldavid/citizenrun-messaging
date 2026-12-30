import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const FOCUS = [
  {
    selector:
      'CallExpression[callee.object.name=/^(it|test|describe)$/][callee.property.name=/^(only|skip|todo)$/]',
    message: 'No focused, skipped or pending tests: every test runs.',
  },
];
const NO_DEFAULT = {
  selector: 'ExportDefaultDeclaration',
  message: 'A default export is allowed only in configuration files.',
};
// What only one kind of host has. The portable part of the package runs in a browser, on a phone
// and on a server.
const HOST_ONLY = ['process', 'Buffer', 'window', 'document', 'navigator', 'localStorage', 'fetch'];

export default defineConfig([
  globalIgnores(['**/node_modules/**', '**/dist/**', 'out/**', 'prototype/**']),
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/ban-ts-comment': [
        'error',
        { 'ts-ignore': true, 'ts-expect-error': 'allow-with-description' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'separate-type-imports' },
      ],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  { linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' } },
  {
    files: ['scripts/**/*.ts', 'packages/**/*.ts'],
    rules: { 'no-restricted-syntax': ['error', NO_DEFAULT, ...FOCUS] },
  },
  {
    files: ['packages/*/src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-console': 'error',
      'no-restricted-globals': ['error', ...HOST_ONLY],
    },
  },
  {
    // Nothing portable depends on the server part.
    files: ['packages/*/src/**/*.ts'],
    ignores: ['packages/*/src/server/**', '**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['node:*'], message: 'Only the server entry may use Node.' },
            {
              group: ['**/server/**'],
              message: 'The portable part never imports the server part.',
            },
          ],
        },
      ],
    },
  },
]);
