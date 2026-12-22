// lib/api.ts — the app's own HTTP API, for the seed step.
//
// Seeding goes through the server's routes wherever there is one, so the data is
// validated by the code that will read it. The exceptions (recorded history, which
// no route writes) are in seed/history.ts and are written before the server starts.

/** The seed step's view of the app's API. Responses are whatever the route sent, so they are `any`. */
export type Api = ReturnType<typeof makeApi>;

export function makeApi(base: string) {
  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(`${base}${path}`, {
      signal: AbortSignal.timeout(30_000),
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${typeof json === "string" ? json : JSON.stringify(json)}`);
    return json;
  }
  return {
    get: (p: string) => call("GET", p),
    post: (p: string, b: unknown = {}) => call("POST", p, b),
    put: (p: string, b?: unknown) => call("PUT", p, b),
    patch: (p: string, b?: unknown) => call("PATCH", p, b),
    del: (p: string) => call("DELETE", p),
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll until `fn` returns something truthy. */
export async function until<T>(fn: () => T | Promise<T>, what: string, ms = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}
