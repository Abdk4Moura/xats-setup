// The one place that decides the environment every test process runs in.
//
// Every test file imports this module first, and scripts/run-tests.mjs also
// preloads it, so `npm test` and a direct `node --test <file>` behave the same
// on any machine, with or without an overlay or a Claude session.
//
// 1. No host overlay decides trust or device labels inside a test. On a machine
//    running tunlion (or tailscale), the peer runtime would otherwise pick
//    overlay-members trust and refuse the manual pairing that most peer tests
//    exercise, and daemons would label themselves with the host's overlay name.
//    Tests that exercise a provider inject it, or set these per spawned process.
// 2. The calling Claude Code session's messaging socket and token never leak
//    into a test.
// 3. Console text goes to stderr. Node's test runner (22.x) reads a test file's
//    stdout as a mix of its own serialized messages and plain text, and plain
//    non-ASCII text (the installer's check marks, for one) intermittently
//    corrupts that stream: "Unable to deserialize cloned data due to invalid or
//    unsupported version", though every test in the file passed. 300 tests that
//    console.log a check mark fail 5 of 5 runs; on stderr, 0 of 5. The runner's
//    own messages still use process.stdout.
process.env.XATS_TUNLION = 'off';
process.env.XATS_TAILSCALE = 'off';
process.env.XATS_OVERLAY_NAME = 'off';
delete process.env.CLAUDE_CODE_MESSAGING_SOCKET;
delete process.env.CLAUDE_CODE_MESSAGING_TOKEN;
if (process.env.NODE_TEST_CONTEXT) {
  for (const method of ['log', 'info', 'debug']) {
    console[method] = (...args) => console.error(...args);
  }
}
