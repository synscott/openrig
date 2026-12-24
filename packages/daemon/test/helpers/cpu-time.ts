/** Processor time this process has used, in milliseconds. For "runs in linear time" checks: unlike the clock, it doesn't
 *  count the time this system gives to other programs. In a virtual machine, time taken by the host can still count. */
export function cpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1_000;
}
