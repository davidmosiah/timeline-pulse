import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createServer } from "../dist/index.js";
import { listenHttpV2 } from "../dist/http-v2.js";

const initBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "http-v2-test", version: "0" }
  }
};

function rawHttpRequest(urlStr, { method = "GET", headers = {}, body } = {}) {
  const parsed = new URL(urlStr);
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("v2 stateless HTTP: dual listen, health, sessionless initialize", async () => {
  const first = await listenHttpV2({
    name: "timeline-pulse",
    version: "test",
    createServer,
    host: "127.0.0.1",
    port: 0
  });
  const second = await listenHttpV2({
    name: "timeline-pulse",
    version: "test",
    createServer,
    host: "127.0.0.1",
    port: 0
  });
  try {
    for (const { url } of [first, second]) {
      const health = await (await fetch(`${url}/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.name, "timeline-pulse");
      const mcpRes = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(initBody)
      });
      const text = await mcpRes.text();
      assert.equal(mcpRes.headers.get("mcp-session-id"), null);
      assert.match(text, /"jsonrpc"\s*:\s*"2\.0"/);
      assert.doesNotMatch(text, /<html/i);
    }
  } finally {
    await first.close();
    await second.close();
  }
});

test("v2 stateless HTTP: hardening (405, 400 invalid JSON, 413 body limit, 403 DNS rebinding, port validation)", async () => {
  await assert.rejects(
    () => listenHttpV2({ name: "timeline-pulse", version: "test", createServer, host: "127.0.0.1", port: Number.NaN }),
    RangeError
  );
  await assert.rejects(
    () => listenHttpV2({ name: "timeline-pulse", version: "test", createServer, host: "127.0.0.1", port: 70000 }),
    RangeError
  );

  const srv = await listenHttpV2({
    name: "timeline-pulse",
    version: "test",
    createServer,
    host: "127.0.0.1",
    port: 0
  });
  try {
    const getMcp = await fetch(`${srv.url}/mcp`, { method: "GET" });
    assert.equal(getMcp.status, 405);
    assert.equal(getMcp.headers.get("allow"), "POST");

    const badJson = await fetch(`${srv.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json"
    });
    assert.equal(badJson.status, 400);
    const badJsonBody = await badJson.json();
    assert.equal(badJsonBody.error.code, -32700);

    const oversized = await rawHttpRequest(`${srv.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "a".repeat(1024 * 1024 + 64) })
    });
    assert.equal(oversized.status, 413);

    const badOrigin = await fetch(`${srv.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify(initBody)
    });
    assert.equal(badOrigin.status, 403);

    const badHost = await rawHttpRequest(`${srv.url}/mcp`, {
      method: "POST",
      headers: { host: "evil.example", "content-type": "application/json" },
      body: JSON.stringify(initBody)
    });
    assert.equal(badHost.status, 403);
  } finally {
    await srv.close();
  }
});

test("stateless HTTP binds only to loopback", async () => {
  for (const host of ["0.0.0.0", "::", "example.invalid", "127.0.0.1.example.invalid", "other.localhost"]) {
    await assert.rejects(listenHttpV2({ name: "fixture", version: "test", createServer, host, port: 0 }), /loopback/);
  }
  for (const maxBodyBytes of [NaN, Infinity, 0, 0.5, 1048577]) {
    await assert.rejects(listenHttpV2({ name: "fixture", version: "test", createServer, maxBodyBytes, port: 0 }), /maxBodyBytes/);
  }
  const local = await listenHttpV2({ name: "fixture", version: "test", createServer, host: "localhost", port: 0 });
  try {
    assert.equal(new URL(local.url).hostname, "127.0.0.1");
    assert.equal((await fetch(local.url + "/health")).status, 200);
    const foreign = await fetch(local.url + "/health", { headers: { Origin: "https://other.invalid" } });
    assert.equal(foreign.status, 403);
    for (const origin of ["http://127.0.0.1:1", local.url.replace("127.0.0.1", "localhost"), local.url.replace("http:", "https:")]) {
      assert.equal((await fetch(local.url + "/health", { headers: { Origin: origin } })).status, 403);
    }
    assert.equal((await fetch(local.url + "/health", { headers: { Origin: local.url } })).status, 200);
  } finally {
    await local.close();
  }
});
