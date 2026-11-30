// Preloaded with `node --import` so csb thinks it runs in a terminal while the
// test feeds keystrokes through a pipe. Zero-dependency stand-in for a pty.
process.stdin.isTTY = true
process.stdin.setRawMode = () => process.stdin
process.stdout.isTTY = true
process.stdout.columns ??= 100
process.stdout.rows ??= 40
