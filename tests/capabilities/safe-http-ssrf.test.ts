import test from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import {
  isPrivateOrReservedIp,
  resolveAndValidateDestination,
  safeConnectionFetch,
} from "../../src/capabilities/safe-http.js";

const blockedIpv4 = [
  "0.0.0.0", "0.1.2.3",
  "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.1.1",
  "169.254.169.254", "169.254.170.2", "100.64.0.1", "100.127.255.255",
  "192.0.0.1", "192.0.2.1", "192.88.99.1", "198.18.0.1", "198.19.255.255",
  "198.51.100.1", "203.0.113.1", "224.0.0.1", "239.255.255.255",
  "240.0.0.1", "255.255.255.255",
];

const blockedIpv6 = [
  "::", "0:0:0:0:0:0:0:0",
  "fc00::1", "fdff:ffff::1", "fe80::1", "febf::1", "fec0::1",
  "ff02::1", "ffff::1", "100::1", "2001:db8::1", "2001:2::1", "2001:20::1",
  "2002:a00:1::1", "3fff::1", "4000::1",
  "::10.0.0.1", "::ffff:10.0.0.1", "::ffff:ac10:1", "::ffff:c0a8:101",
  "0:0:0:0:0:ffff:10.0.0.1", "0000:0000:0000:0000:0000:ffff:0a00:0001",
  "::ffff:169.254.169.254", "0:0:0:0:0:ffff:6440:1", "::ffff:0:0",
  "::ffff:e000:1", "64:ff9b::a00:1", "64:ff9b:1::a00:1", "::ffff:0:a00:1",
];

const loopback = [
  "127.0.0.1", "127.255.255.254", "2130706433", "0177.0.0.1", "0x7f.0.0.1",
  "::1", "0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:0000:0000:0001",
  "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1",
];

const publicIps = [
  "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1",
  "172.15.255.255", "172.32.0.1", "192.0.3.1", "198.51.101.1", "203.0.114.1",
  "2001:4860:4860::8888", "2606:4700:4700::1111", "2a00:1450::1",
  "::ffff:8.8.8.8", "0:0:0:0:0:ffff:808:808",
];

for (const allowLoopback of [false, true]) {
  test(`SSRF: private/reserved IPv4 stays blocked with allowLoopback=${allowLoopback}`, () => {
    for (const ip of [...blockedIpv4, "167772161", "012.0.0.1", "0x0a.0.0.1"]) {
      assert.equal(isPrivateOrReservedIp(ip, allowLoopback), true, ip);
    }
  });

  test(`SSRF: IPv6 special ranges and mapped private addresses stay blocked with allowLoopback=${allowLoopback}`, () => {
    for (const ip of blockedIpv6) {
      assert.equal(isPrivateOrReservedIp(ip, allowLoopback), true, ip);
    }
  });

  test(`SSRF: only actual loopback follows allowLoopback=${allowLoopback}`, () => {
    for (const ip of loopback) {
      assert.equal(isPrivateOrReservedIp(ip, allowLoopback), !allowLoopback, ip);
    }
    for (const ip of publicIps) {
      assert.equal(isPrivateOrReservedIp(ip, allowLoopback), false, ip);
    }
  });

  test(`SSRF: direct private/reserved URLs are refused before DNS with allowLoopback=${allowLoopback}`, async (t) => {
    const lookup = t.mock.method(dns, "lookup", async () => {
      throw new Error("direct blocked addresses must never reach DNS");
    });
    syncBuiltinESMExports();
    t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });

    for (const ip of [...blockedIpv4, ...blockedIpv6, "167772161", "012.0.0.1", "0x0a.0.0.1"]) {
      const host = ip.includes(":") ? `[${ip}]` : ip;
      await assert.rejects(
        safeConnectionFetch(`http://${host}/`, { allowLoopback }),
        /SSRF blocked/,
        ip,
      );
    }
    assert.equal(lookup.mock.callCount(), 0, "no DNS or socket is needed for blocked literal IPs");
  });

  test(`SSRF: every DNS answer is checked, regardless of order, with allowLoopback=${allowLoopback}`, async (t) => {
    let answers: { address: string; family: number }[] = [];
    const lookup = t.mock.method(dns, "lookup", async () => answers);
    syncBuiltinESMExports();
    t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });

    for (const address of [...blockedIpv4, ...blockedIpv6, ...(!allowLoopback ? loopback : [])]) {
      const unsafe = { address, family: address.includes(":") ? 6 : 4 };
      const safe = { address: "93.184.216.34", family: 4 };
      for (answers of [[safe, unsafe], [unsafe, safe]]) {
        await assert.rejects(
          resolveAndValidateDestination(new URL("http://mixed.example/"), allowLoopback),
          /SSRF blocked/,
          address,
        );
      }
    }
  });

  test(`SSRF: redirect hops reject private literals and DNS answers with allowLoopback=${allowLoopback}`, async (t) => {
    let location = "";
    let unsafeAddress = "10.0.0.1";
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits++;
      res.writeHead(302, { location });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
    const port = (server.address() as net.AddressInfo).port;
    const lookup = t.mock.method(dns, "lookup", async (host: string) => {
      assert.ok(host === "public.example" || host === "private.example", host);
      const address = host === "public.example" ? "93.184.216.34" : unsafeAddress;
      return [{ address, family: address.includes(":") ? 6 : 4 }];
    });
    // Exercise real HTTP and redirects using only a local fixture. A public
    // validated IP is remapped here; any unsafe socket attempt fails closed.
    const connect = net.connect;
    const sockets: string[] = [];
    const connection = t.mock.method(net, "connect", (options: net.NetConnectOpts) => {
      const host = "host" in options ? options.host : undefined;
      sockets.push(host ?? "");
      if (host !== "93.184.216.34") throw new Error(`test forbids socket to ${host}`);
      return connect({ host: "127.0.0.1", port });
    });
    syncBuiltinESMExports();
    t.after(() => { lookup.mock.restore(); connection.mock.restore(); syncBuiltinESMExports(); });

    for (unsafeAddress of ["10.0.0.1", "172.16.1.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::", "ff02::1", "0:0:0:0:0:ffff:a00:1"]) {
      const literal = unsafeAddress.includes(":") ? `[${unsafeAddress}]` : unsafeAddress;
      for (location of [`http://${literal}/secret`, "http://private.example/secret"]) {
        const before = sockets.length;
        await assert.rejects(
          safeConnectionFetch(`http://public.example:${port}/`, { allowLoopback, timeoutMs: 2000 }),
          /SSRF blocked/,
          location,
        );
        assert.equal(sockets.length, before + 1, "only the initial public hop may open a socket");
      }
    }
    assert.equal(hits, 16, "the fixture served only the initial hops");
  });
}

test("SSRF: public DNS selection stays pinned and does not resolve again when connecting", async (t) => {
  const server = http.createServer((req, res) => {
    res.end(`safe:${req.headers.host}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  const port = (server.address() as net.AddressInfo).port;
  const lookup = t.mock.method(dns, "lookup", async (host: string) => {
    assert.equal(host, "pinned.example");
    assert.equal(lookup.mock.callCount(), 0, "rebinding must not trigger another DNS lookup");
    return [
      { address: "2606:4700:4700::1111", family: 6 },
      { address: "93.184.216.34", family: 4 },
    ];
  });
  const connect = net.connect;
  const connection = t.mock.method(net, "connect", (options: net.NetConnectOpts) => {
    assert.equal("host" in options && options.host, "93.184.216.34");
    return connect({ host: "127.0.0.1", port });
  });
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); connection.mock.restore(); syncBuiltinESMExports(); });

  const result = await safeConnectionFetch(`http://pinned.example:${port}/`, { timeoutMs: 2000 });
  assert.equal(result.status, 200);
  assert.equal(result.text, `safe:pinned.example:${port}`);
  assert.equal(lookup.mock.callCount(), 1);
});

test("SSRF: explicitly allowed loopback still supports real local HTTP", async (t) => {
  const server = http.createServer((_req, res) => res.end("local fixture"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  const port = (server.address() as net.AddressInfo).port;
  const result = await safeConnectionFetch(`http://127.0.0.1:${port}/`, { allowLoopback: true });
  assert.equal(result.status, 200);
  assert.equal(result.text, "local fixture");
});
