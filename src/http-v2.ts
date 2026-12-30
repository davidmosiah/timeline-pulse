/**
 * Streamable HTTP v2 stateless transport — same contract as garmin-mcp:
 * no session id, JSON responses, new MCP server per POST, loopback default.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

type Connectable = {
  connect: (transport: StreamableHTTPServerTransport) => Promise<void>;
  close: () => Promise<void>;
};

export type HttpV2Options = {
  name: string;
  version: string;
  createServer: () => Connectable;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
};

class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly rpcCode: number;
  readonly headers?: Record<string, string>;

  constructor(statusCode: number, rpcCode: number, message: string, headers?: Record<string, string>) {
    super(message);
    this.statusCode = statusCode;
    this.rpcCode = rpcCode;
    this.headers = headers;
  }
}

export function validatePort(port: number | undefined, fallback = 3000): number {
  const value = port === undefined ? fallback : port;
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new RangeError(`Invalid port: ${String(port)} (expected integer 0-65535)`);
  }
  return value;
}

function formatUrlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

// This transport serves only local clients. Normalize localhost without
// asking DNS and reject wildcard or external bind addresses up front.
function bindAddress(value: string): string {
  if (value.toLowerCase() === "localhost" || value === "127.0.0.1") return "127.0.0.1";
  if (value === "::1" || value === "[::1]") return "::1";
  throw new Error("HTTP requires loopback: use localhost, 127.0.0.1 or ::1.");
}

function localAuthority(value: string, port: number): boolean {
  const match = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i.exec(value);
  if (!match) return false;
  const requested = match[2] ? Number(match[2]) : 80;
  return requested <= 65535 && port === requested;
}

function checkLoopbackHeaders(req: IncomingMessage, bindHost: string): string | null {
  bindAddress(bindHost);
  if (!req.headers.host || !req.socket.localPort || !localAuthority(req.headers.host, req.socket.localPort)) {
    return "Forbidden: non-loopback Host header";
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const expected = new URL("http://" + req.headers.host).origin;
    if (origin.toLowerCase() !== expected) {
      return "Forbidden: non-loopback Origin header";
    }
  }
  return null;
}

function sendJsonRpcError(
  res: ServerResponse,
  statusCode: number,
  rpcCode: number,
  message: string,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(statusCode, { "content-type": "application/json", ...(extraHeaders ?? {}) });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: rpcCode, message }, id: null }));
}

function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        req.resume();
        reject(
          new HttpRequestError(413, -32600, `Payload too large (limit ${maxBytes} bytes)`, {
            connection: "close"
          })
        );
        return;
      }
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.resume();
        reject(
          new HttpRequestError(413, -32600, `Payload too large (limit ${maxBytes} bytes)`, {
            connection: "close"
          })
        );
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpRequestError(400, -32700, "Parse error: invalid JSON"));
      }
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

export async function handleHttpV2Request(
  options: HttpV2Options,
  req: IncomingMessage,
  res: ServerResponse,
  body?: unknown
): Promise<void> {
  const bindHost = options.host ?? "127.0.0.1";
  const headerError = checkLoopbackHeaders(req, bindHost);
  if (headerError) {
    sendJsonRpcError(res, 403, -32600, headerError);
    return;
  }
  const url = new URL(req.url ?? "/", `http://${formatUrlHost(bindHost)}`);
  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, name: options.name, version: options.version }));
    return;
  }
  if (url.pathname === "/mcp") {
    if (req.method !== "POST") {
      sendJsonRpcError(res, 405, -32000, "Method not allowed; use POST /mcp", { allow: "POST" });
      return;
    }
    const server = options.createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    res.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
}

export function listenHttpV2(options: HttpV2Options): Promise<{ url: string; close: () => Promise<void> }> {
  let host: string;
  let port: number;
  try {
    host = bindAddress(options.host ?? "127.0.0.1");
    port = validatePort(options.port, 3000);
  } catch (error) {
    return Promise.reject(error);
  }
  const urlHost = formatUrlHost(host);
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > MAX_BODY_BYTES) {
    return Promise.reject(new Error("maxBodyBytes must be an integer between 1 and 1048576."));
  }
  return new Promise((resolve, reject) => {
    const httpServer = createServer((req, res) => {
      const run = async () => {
        const headerError = checkLoopbackHeaders(req, host);
        if (headerError) {
          throw new HttpRequestError(403, -32600, headerError);
        }
        const url = new URL(req.url ?? "/", `http://${urlHost}`);
        const body = req.method === "POST" && url.pathname === "/mcp" ? await readJsonBody(req, maxBodyBytes) : undefined;
        await handleHttpV2Request({ ...options, host }, req, res, body);
      };
      run().catch((error) => {
        if (error instanceof HttpRequestError) {
          if (!res.headersSent) {
            sendJsonRpcError(res, error.statusCode, error.rpcCode, error.message, error.headers);
          }
          return;
        }
        console.error("MCP HTTP request failed.");
        if (!res.headersSent) {
          sendJsonRpcError(res, 500, -32603, "Internal server error");
        }
      });
    });
    httpServer.on("error", reject);
    httpServer.listen(port, host, () => {
      const addr = httpServer.address();
      const bound = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        url: `http://${urlHost}:${bound}`,
        close: () =>
          new Promise((done, fail) => {
            httpServer.close((err) => (err ? fail(err) : done()));
          })
      });
    });
  });
}
