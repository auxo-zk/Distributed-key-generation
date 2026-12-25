module.exports = {
  root: true,
  env: {
    browser: true,
    node: true,
    jest: true,
  },
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/eslint-recommended',
    'plugin:@typescript-eslint/recommended',
    'plugin:o1js/recommended',
  ],
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 'latest',
  },
  plugins: ['@typescript-eslint', 'o1js'],
  rules: {
    'no-constant-condition': 'off',
    'prefer-const': 'off',
    // Accounts have 32 fields since o1js 3, the rule still expects 8
    'o1js/no-greater-storage-limit-in-circuit': 'off',
  },
};
