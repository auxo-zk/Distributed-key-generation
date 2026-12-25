/** @type {import('@ts-jest/dist/types').InitialOptionsTsJest} */
export default {
  verbose: true,
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  globals: {
    'ts-jest': {
      useESM: true,
    },
  },
  testTimeout: 4_000_000,
  transform: {
    '^.+\\.(t)s$': 'ts-jest',
    '^.+\\.(j)s$': 'babel-jest',
  },
  resolver: '<rootDir>/jest-resolver.cjs',
  transformIgnorePatterns: [
    '<rootDir>/node_modules/(?!(tslib|o1js/node_modules/tslib))',
  ],
  // modulePaths: ['<rootDir>/build/node/'],
  // Real proofs are only tested locally: GitHub sets CI
  testPathIgnorePatterns: [
    '/node_modules/',
    ...(process.env.CI ? ['\\.proof\\.test\\.ts$'] : []),
  ],
  modulePathIgnorePatterns: ['<rootDir>/build/*'],
  moduleNameMapper: {
    '^(\\.{1,2}/.+)\\.js$': '$1',
  },
};
