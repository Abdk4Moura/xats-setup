// Preloaded into every test process by scripts/run-tests.mjs.
//
// Node's test runner (22.x) reads a test file's stdout as a mix of its own
// serialized messages and plain text. Plain text with non-ASCII characters
// (the installer's "✓" and "·" log marks, for one) intermittently corrupts that
// stream and the whole file fails with "Unable to deserialize cloned data due
// to invalid or unsupported version", though every test in it passed.
// Reproduced in isolation: 300 tests that console.log "✓ ..." fail 5 of 5 runs;
// the same text on stderr fails 0 of 5. So in a test process the console's
// text goes to stderr, which the runner passes through untouched. The runner's
// own messages still use process.stdout and are not affected.
if (process.env.NODE_TEST_CONTEXT) {
  for (const method of ['log', 'info', 'debug']) {
    console[method] = (...args) => console.error(...args);
  }
}
