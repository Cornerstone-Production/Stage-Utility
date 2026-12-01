import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import * as net from "node:net";
import { describe, it } from "node:test";

import type { VideoPorts } from "../../types/video.js";
import { busyPorts } from "./port-check.js";

interface Held<T> {
  handle: T;
  port: number;
  close(): Promise<void>;
}

function openTcp(host: string): Promise<Held<net.Server>> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    // busyPorts()'s "who holds it" lookup opens a real TCP connection
    // (describePortHolder probes GET /api/version). A server with no
    // 'connection' listener still accepts it and counts it as active, so
    // with nothing destroying the socket server.close() below waits
    // forever for a connection the probe already gave up on. Destroying it
    // on accept keeps this a bare "something is listening" fixture, never
    // an actual server, and makes describePortHolder's probe fail fast
    // instead of running out its 1.5 s timeout.
    server.on("connection", (socket) => socket.destroy());
    server.once("error", reject);
    server.listen({ port: 0, host }, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("TCP listener produced no port"));
        return;
      }
      resolve({
        handle: server,
        port: address.port,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

function openUdp(host: string): Promise<Held<dgram.Socket>> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    socket.once("error", reject);
    socket.bind(0, host, () => {
      const address = socket.address();
      resolve({
        handle: socket,
        port: address.port,
        close: () => new Promise((res) => socket.close(() => res())),
      });
    });
  });
}

describe("busyPorts", () => {
  it("reports a held TCP loopback port and a held UDP LAN port, and nothing once both are released", async () => {
    // Real free ports, resolved by the OS (port 0) rather than picked by
    // hand, so this cannot collide with anything already bound on the test
    // host. Six fields, six ports: two are kept open through the first
    // check (one per protocol, on the host busyPorts itself will probe —
    // 127.0.0.1 for the loopback field, 0.0.0.0 for the LAN field), the
    // other four are opened and released immediately, so they are real,
    // momentarily-free ports rather than arbitrary numbers that might
    // already be in use for something else entirely.
    const heldTcp = await openTcp("127.0.0.1");
    const heldUdp = await openUdp("0.0.0.0");
    const spareRtmp = await openTcp("0.0.0.0");
    const spareWebrtcUdp = await openUdp("0.0.0.0");
    const spareWebrtcHttp = await openTcp("127.0.0.1");
    const spareApi = await openTcp("127.0.0.1");
    const spareRtsp = await openTcp("127.0.0.1");
    await Promise.all([spareRtmp.close(), spareWebrtcUdp.close(), spareWebrtcHttp.close(), spareApi.close(), spareRtsp.close()]);

    const ports: VideoPorts = {
      rtmp: spareRtmp.port,
      srt: heldUdp.port,
      webrtcUdp: spareWebrtcUdp.port,
      webrtcHttp: spareWebrtcHttp.port,
      hls: heldTcp.port,
      api: spareApi.port,
      rtsp: spareRtsp.port,
    };

    // try/finally, not a bare sequence: an assertion throwing above would
    // otherwise skip the close() below and leave heldTcp/heldUdp bound —
    // live handles that keep the process's event loop open and hang the
    // whole test run rather than just failing this one test.
    try {
      const busy = await busyPorts(ports);
      assert.equal(busy.length, 2, `expected exactly the two held ports busy, got ${JSON.stringify(busy)}`);
      // Keyed by protocol and port: TCP and UDP are separate port spaces, so the
      // OS can hand heldTcp and heldUdp the same number, and a map on the number
      // alone then keeps only one of them.
      const busyKeys = busy.map((b) => `${b.proto}:${b.port}`).sort();
      assert.deepEqual(busyKeys, [`tcp:${heldTcp.port}`, `udp:${heldUdp.port}`].sort());
      // Held by this very process, so the real lsof/ss lookup must name it.
      for (const entry of busy) {
        assert.deepEqual(
          entry.holder.kind === "process" ? entry.holder.pid : entry.holder,
          process.pid,
          `${entry.proto} ${entry.port}: expected this process named as the holder`,
        );
      }
    } finally {
      await Promise.all([heldTcp.close(), heldUdp.close()]);
    }

    const afterRelease = await busyPorts(ports);
    assert.deepEqual(afterRelease, [], "both released ports must read as free");
  });
});

describe("busyPorts, checked again and again", () => {
  // The relay's pre-launch retry calls busyPorts on every attempt, for as
  // long as a port stays taken. A probe socket whose bind failed was never
  // closed: one leaked UDP socket, and its file descriptor, per attempt.
  it("closes its probe socket when a held UDP port refuses the bind", async () => {
    const held = await openUdp("0.0.0.0");
    const spares = await Promise.all([openTcp("0.0.0.0"), openUdp("0.0.0.0"), openTcp("127.0.0.1"), openTcp("127.0.0.1"), openTcp("127.0.0.1"), openTcp("127.0.0.1")]);
    await Promise.all(spares.map((s) => s.close()));
    const [rtmp, webrtcUdp, webrtcHttp, hls, api, rtsp] = spares.map((s) => s.port) as [number, number, number, number, number, number];
    const ports: VideoPorts = { rtmp, srt: held.port, webrtcUdp, webrtcHttp, hls, api, rtsp };
    const udpHandles = () => process.getActiveResourcesInfo().filter((r) => r === "UDPWrap").length;
    // A closed socket's handle is released a little after its close
    // callback, so a count is read once it has stopped falling.
    const settled = async (atMost: number | null) => {
      for (let i = 0; i < 100; i++) {
        const n = udpHandles();
        if (atMost !== null && n <= atMost) return n;
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (atMost === null && udpHandles() === n) return n;
      }
      return udpHandles();
    };
    try {
      const before = await settled(null);
      for (let i = 0; i < 5; i++) await busyPorts(ports);
      assert.equal(await settled(before), before, "every failed UDP probe left its socket open");
    } finally {
      await held.close();
    }
  });

  it("checks the RTSP port only when the relay will bind it", async () => {
    const [rtmp, webrtcUdp, webrtcHttp, hls, api, srt] = await Promise.all(
      [openTcp("0.0.0.0"), openUdp("0.0.0.0"), openTcp("127.0.0.1"), openTcp("127.0.0.1"), openTcp("127.0.0.1"), openUdp("0.0.0.0")],
    );
    const heldRtsp = await openTcp("127.0.0.1");
    const ports: VideoPorts = {
      rtmp: rtmp.port, srt: srt.port, webrtcUdp: webrtcUdp.port, webrtcHttp: webrtcHttp.port, hls: hls.port, api: api.port, rtsp: heldRtsp.port,
    };
    await Promise.all([rtmp, srt, webrtcUdp, webrtcHttp, hls, api].map((h) => h.close()));
    try {
      assert.deepEqual(await busyPorts(ports), [], "a taken RTSP port stopped a relay that will not use it");
      assert.deepEqual(await busyPorts(ports, false), []);
      const busy = await busyPorts(ports, true);
      assert.deepEqual(busy.map((b) => [b.port, b.proto]), [[heldRtsp.port, "tcp"]]);
    } finally {
      await heldRtsp.close();
    }
  });
});
