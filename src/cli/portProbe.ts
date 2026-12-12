import net from "node:net";

/**
 * Every address a local dev server commonly binds. A port counts as free
 * only when *all* of them accept a bind: a process on `[::1]:3000` (what
 * `localhost` resolves to on Node ≥17) or an IPv6-only `[::]:3000` leaves
 * `0.0.0.0:3000` bindable, so an IPv4-only probe happily hands out a port
 * the browser's `localhost:3000` then routes to someone else.
 */
const PROBE_HOSTS = ["0.0.0.0", "::", "127.0.0.1", "::1"] as const;

/** Bind errors that mean "this address family is unavailable here", not
 *  "the port is taken" — an IPv6-less container must not mark every
 *  port busy. */
const UNSUPPORTED_ADDRESS = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT"]);

const canBind = (port: number, host: string): Promise<boolean> =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code !== undefined && UNSUPPORTED_ADDRESS.has(error.code));
    });
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => {
        resolve(true);
      });
    });
  });

/** True when `port` is free on IPv4 and IPv6, wildcard and loopback. */
export const isPortFree = async (port: number): Promise<boolean> => {
  for (const host of PROBE_HOSTS) {
    if (!(await canBind(port, host))) return false;
  }
  return true;
};

/**
 * First port in `[from, to]` free on every probed address, or
 * `undefined` when the whole range is taken (the caller then lets the
 * server pick on its own).
 */
export const findFreePort = async (
  from: number,
  to: number,
): Promise<number | undefined> => {
  for (let port = from; port <= to; port++) {
    if (await isPortFree(port)) return port;
  }
  return undefined;
};
