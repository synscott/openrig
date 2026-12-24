let installed = false;

/** For a command that prints until it is stopped: end it, as a success, once nothing reads its output any more. Any other
 *  command finishes what it does and keeps its own exit code (bin-wrapper.ts). */
export function endWhenStdoutCloses(): void {
  if (installed) return;
  installed = true;
  process.stdout.on("error", (error: NodeJS.ErrnoException) => { if (error.code === "EPIPE") process.exit(0); });
}
