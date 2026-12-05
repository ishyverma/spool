import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * Network faults the proxy applies to every chunk in both directions. TCP never shows its
 * user a lost packet: the sender retransmits, so a stream sees loss as a stall of about one
 * retransmission timeout while everything behind the packet waits. That is what `lossRate`
 * models, per chunk. `resetRate` is the rarer fault a stream does see: the connection reset.
 */
export interface Toxics {
  /** Added to every chunk, each way. */
  readonly latencyMs: number;
  /** A further random delay up to this, per chunk. Order is kept, as TCP keeps it. */
  readonly jitterMs: number;
  /** The chance that a chunk was "lost" and arrives one retransmission timeout late. */
  readonly lossRate: number;
  readonly retransmitMs: number;
  /**
   * The chance, per chunk from the client, that the connection is reset instead. Only the
   * client's chunks roll it, so every reset cuts off something the client sent: the worst
   * moment, with a request in flight and its reply never coming.
   */
  readonly resetRate: number;
}

export interface Proxy {
  readonly url: string;
  /** Connections accepted so far, and resets injected. */
  readonly stats: {
    connections: number;
    resets: number;
    refused: number;
    /** Socket errors seen on each side, by code: who broke a connection the proxy did not. */
    errors: Record<string, number>;
  };
  setToxics(toxics: Toxics | undefined): void;
  /** Resets the connection of the next chunk any client sends, with or without toxics. */
  armReset(): void;
  close(): Promise<void>;
}

export interface Backend {
  readonly host: string;
  readonly port: number;
}

/**
 * A TCP proxy for chaos scenarios, in front of one or more engines, standing in for both
 * the load balancer and Toxiproxy. Each new connection goes to the next of `backends()`,
 * round robin, so when an engine dies its workers reconnect to the others, as they would
 * behind a load balancer. With toxics set it delays, stalls and resets traffic.
 */
export async function startProxy(backends: () => readonly Backend[]): Promise<Proxy> {
  let toxics: Toxics | undefined;
  let resetArmed = false;
  let next = 0;
  const errors: Record<string, number> = {};
  const stats = { connections: 0, resets: 0, refused: 0, errors };
  const count = (side: string) => (error: NodeJS.ErrnoException) => {
    const key = `${side} ${error.code ?? error.message}`;
    errors[key] = (errors[key] ?? 0) + 1;
  };
  const sockets = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();

  const later = (atMs: number, action: () => void) => {
    const timer = setTimeout(
      () => {
        timers.delete(timer);
        action();
      },
      Math.max(0, atMs - Date.now()),
    );
    timers.add(timer);
  };

  // One direction of a connection. Each chunk is delivered no earlier than the one before
  // it, so delays never reorder bytes.
  const pipe = (from: Socket, to: Socket, fromClient: boolean) => {
    let lastDelivery = 0;
    from.on("data", (chunk: Buffer) => {
      const faults = toxics;
      if (faults === undefined && !resetArmed && lastDelivery <= Date.now()) {
        to.write(chunk);
        return;
      }
      const reset =
        fromClient && (resetArmed || (faults !== undefined && Math.random() < faults.resetRate));
      if (reset) {
        resetArmed = false;
        stats.resets += 1;
        from.resetAndDestroy();
        to.resetAndDestroy();
        return;
      }
      let delay = 0;
      if (faults !== undefined) {
        delay = faults.latencyMs + Math.random() * faults.jitterMs;
        if (Math.random() < faults.lossRate) delay += faults.retransmitMs;
      }
      lastDelivery = Math.max(Date.now() + delay, lastDelivery);
      later(lastDelivery, () => {
        if (!to.destroyed) to.write(chunk);
      });
    });
    // A closed side closes the other once the bytes ahead of the close are delivered.
    const close = () => {
      later(lastDelivery, () => to.end());
    };
    from.on("end", close);
    from.on("error", () => {
      later(lastDelivery, () => to.destroy());
    });
  };

  const server = createServer((client) => {
    stats.connections += 1;
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    const live = backends();
    const backend = live[next++ % Math.max(1, live.length)];
    if (backend === undefined) {
      stats.refused += 1;
      client.destroy();
      return;
    }
    const upstream = createConnection(backend);
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    // An engine killed with kill -9 refuses the connection or drops it: the client sees a
    // closed connection and reconnects, which the next round of round robin sends elsewhere.
    upstream.on("error", (error) => {
      count("engine")(error);
      if (upstream.bytesRead === 0) stats.refused += 1;
      client.destroy();
    });
    client.on("error", (error) => {
      count("client")(error);
      upstream.destroy();
    });
    pipe(client, upstream, true);
    pipe(upstream, client, false);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // listen() on a TCP port always yields an AddressInfo, not a pipe name.
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    stats,
    setToxics(value) {
      toxics = value;
    },
    armReset() {
      resetArmed = true;
    },
    close: () =>
      new Promise((resolve, reject) => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        for (const socket of sockets) socket.destroy();
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
}

/** The host and port of an engine's URL, for the proxy. */
export function backendOf(url: string): Backend {
  const parsed = new URL(url);
  return { host: parsed.hostname, port: Number(parsed.port) };
}
