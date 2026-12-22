// A test helper: what the page put on /log.

/** The lines the page put on /log while this is installed: wraps whatever `fetch` is
 *  now, passes every call through, and records the `/api/log/client` bodies. Call
 *  `restore()` in a finally. */
export function captureClientLog(): { lines: { tag: string; message: string }[]; restore: () => void } {
  const g = globalThis as unknown as { fetch: (input: unknown, init?: { body?: string }) => Promise<unknown> };
  const real = g.fetch;
  const lines: { tag: string; message: string }[] = [];
  g.fetch = (input, init) => {
    if (String(input).endsWith("/api/log/client")) lines.push(JSON.parse(String(init?.body ?? "{}")) as { tag: string; message: string });
    return real(input, init);
  };
  return { lines, restore: () => void (g.fetch = real) };
}
