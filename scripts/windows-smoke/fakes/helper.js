// The helper a SMOKE-SLOW fake starts (fake.js): it only waits, as a dev server would, until it is
// stopped with its parent's run. Ten minutes at most.
setTimeout(() => process.exit(0), 10 * 60_000);
