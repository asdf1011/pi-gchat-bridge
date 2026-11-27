// Reports one environment variable it was started with, then says it is ready.
//
// Used to prove what a forked child actually receives. `forkAdapter` merges the parent's
// environment, so the only way to know whether a blanked variable really is blank in the child
// is to ask the child.
process.stderr.write(`FIXTURE_ENV ${process.env.FIXTURE_INHERITED ?? "<unset>"}\n`);
process.stdout.write("FIXTURE_ADAPTER_LISTENING 127.0.0.1:0\n");
setInterval(() => {}, 1000);
