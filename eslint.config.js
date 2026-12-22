import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const typed = ['src/main/**/*.ts', 'evals/natural/**/*.ts'];
export default [
  {
    files: [
      'src/main/{index,discussion,archive-agent,chapter-study,portable-rag,web-import}.js',
      'src/main/{bootstrap,ipc}/**/*.js',
      'scripts/{check-*,benchmark-book-policies,rag}.js',
      'evals/**/*.js',
      'tests/{agent-workflow,model-runtime,auxiliary-workflows,observability,trace-*,evaluation*,prompt*,rag-*}.test.js',
    ],
    languageOptions: { globals: globals.node },
    rules: js.configs.recommended.rules,
  },
  ...tseslint.configs.recommended.map((config) => ({ ...config, files: typed })),
  {
    files: typed,
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
    },
  },
];
