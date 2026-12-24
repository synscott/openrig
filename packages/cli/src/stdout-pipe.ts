let installed = false;
let closedCode = 0;

/** For a command that prints until it is stopped: end it once nothing reads its output any more, with `code`. One that
 *  follows work to its end passes 130 until it knows the outcome; a code already set stays. Any other command
 *  finishes what it does and keeps its own exit code (bin-wrapper.ts). */
export function endWhenStdoutCloses(code = 0): void {
  closedCode = code;
  if (installed) return;
  installed = true;
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    // Later in this turn of the event loop, so that a command that has just read its outcome sets its own code first.
    if (error.code === "EPIPE") setImmediate(() => process.exit(process.exitCode ?? closedCode));
  });
}
