module.exports = {
  verbose: true,
  rootDir: '.',
  reporters: [
    'default',
    [
      'jest-junit',
      {
        suiteName: 'Search scale tests',
        outputDirectory: 'results',
        outputName: 'scale-tests.xml',
      },
    ],
  ],
  setupFilesAfterEnv: ['jest-expect-message'],
  testResultsProcessor: 'jest-junit',
  testRunner: 'jest-circus/runner',
  testMatch: ['<rootDir>/tests/scale/**/*.test.js'],
}
