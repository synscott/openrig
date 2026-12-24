/** Processor time this process has used, in milliseconds. For "runs in linear time" checks: unlike the clock, it doesn't
 *  count the time a busy machine gives to other programs. */
export function cpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1_000;
}
