/** The wait before the next retry: `first` after a clean start (`current` 0), then doubling up to `max`. */
export function nextRetryDelay(current: number, first: number, max: number): number {
  return Math.min(max, current === 0 ? first : current * 2);
}

/** `ms` less up to half of it, at random, so clients that failed together (a server
 *  restart) do not retry together. Never more than `ms`, so a cap stays a cap. */
export function withJitter(ms: number, random: () => number = Math.random): number {
  return ms - Math.floor(random() * (ms / 2));
}
