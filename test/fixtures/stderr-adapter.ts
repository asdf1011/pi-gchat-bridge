// Writes one line to stderr, says it is ready, then stays up.
//
// Used to prove where a child's stderr goes. Inherited, it reached the terminal that started the
// bridge and nothing else, which is how a crash-looping adapter died sixty-three times without
// saying why.
process.stderr.write("a diagnostic from the child\n");
process.stdout.write("FIXTURE_ADAPTER_LISTENING 127.0.0.1:0\n");
setInterval(() => {}, 1000);
