import net from "node:net";

import { findFreePort, isPortFree } from "../../src/cli/portProbe";

const listen = (host: string, port = 0): Promise<net.Server | null> =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => {
      // Address family unavailable on this machine (no IPv6) — skip.
      resolve(null);
    });
    server.listen({ port, host }, () => {
      resolve(server);
    });
  });

const close = (server: net.Server | null): Promise<void> =>
  new Promise((resolve) => {
    if (server === null) {
      resolve();
      return;
    }
    server.close(() => {
      resolve();
    });
  });

const portOf = (server: net.Server): number =>
  (server.address() as net.AddressInfo).port;

describe("portProbe", () => {
  it.each(["127.0.0.1", "::1", "0.0.0.0", "::"])(
    "treats a port held on %s as busy",
    async (host) => {
      const server = await listen(host);
      if (server === null) return;
      try {
        expect(await isPortFree(portOf(server))).toBe(false);
      } finally {
        await close(server);
      }
    },
  );

  it("treats an unused port as free", async () => {
    const server = await listen("127.0.0.1");
    if (server === null) return;
    const port = portOf(server);
    await close(server);
    expect(await isPortFree(port)).toBe(true);
  });

  it("findFreePort skips a port taken on IPv6 loopback only", async () => {
    const taken = await listen("::1");
    if (taken === null) return;
    const port = portOf(taken);
    try {
      const found = await findFreePort(port, port + 20);
      expect(found).toBeDefined();
      expect(found).not.toBe(port);
    } finally {
      await close(taken);
    }
  });

  it("findFreePort returns undefined for an exhausted range", async () => {
    const taken = await listen("0.0.0.0");
    if (taken === null) return;
    const port = portOf(taken);
    try {
      expect(await findFreePort(port, port)).toBeUndefined();
    } finally {
      await close(taken);
    }
  });
});
