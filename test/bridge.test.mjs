import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bridgeBin = resolve(packageRoot, "dist/index.js");

test("forwards JSON-RPC POSTs and relays SSE push as stdio JSON lines", async (t) => {
  const workspaceAuthToken = "statelode_live_test_token";
  const sessionId = "session-test";
  const requests = [];
  let sseResponse;

  const server = http.createServer(async (request, response) => {
    if (request.url !== "/mcp") {
      response.writeHead(404);
      response.end();
      return;
    }

    if (request.method === "GET") {
      requests.push({
        method: "GET",
        authorization: request.headers.authorization,
        sessionId: request.headers["mcp-session-id"],
      });

      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      response.write(": connected\n\n");
      sseResponse = response;
      return;
    }

    if (request.method === "POST") {
      const body = await readRequestBody(request);
      const jsonRpcRequest = JSON.parse(body);

      requests.push({
        method: "POST",
        authorization: request.headers.authorization,
        sessionId: request.headers["mcp-session-id"],
        body: jsonRpcRequest,
      });

      response.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: jsonRpcRequest.id,
          result: {
            ok: true,
            method: jsonRpcRequest.method,
          },
        }),
      );
      return;
    }

    response.writeHead(405);
    response.end();
  });

  await listen(server);

  const address = server.address();
  assert.equal(typeof address, "object");
  assert.notEqual(address, null);

  const endpointUrl = `http://127.0.0.1:${address.port}/mcp`;
  const child = spawn(
    process.execPath,
    [bridgeBin, "--url", endpointUrl, "--token", workspaceAuthToken],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const stdoutMessages = collectJsonLines(child.stdout);
  let stderr = "";

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  t.after(() => {
    child.kill();
    sseResponse?.end();
    server.close();
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "task_search",
        arguments: {
          projectId: "statelode",
        },
      },
    })}\n`,
  );

  const postResponse = await waitForMessage(stdoutMessages, (message) => message.id === 1);

  assert.deepEqual(postResponse, {
    jsonrpc: "2.0",
    id: 1,
    result: {
      ok: true,
      method: "tools/call",
    },
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/list",
    })}\n`,
  );
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: {
        uri: "statelode://workspace",
      },
    })}\n`,
  );

  const resourceListResponse = await waitForMessage(stdoutMessages, (message) => message.id === 2);
  const resourceReadResponse = await waitForMessage(stdoutMessages, (message) => message.id === 3);

  assert.deepEqual(resourceListResponse, {
    jsonrpc: "2.0",
    id: 2,
    result: {
      ok: true,
      method: "resources/list",
    },
  });
  assert.deepEqual(resourceReadResponse, {
    jsonrpc: "2.0",
    id: 3,
    result: {
      ok: true,
      method: "resources/read",
    },
  });

  await waitFor(() => sseResponse !== undefined);

  const serverPush = {
    jsonrpc: "2.0",
    method: "notifications/tools/list_changed",
  };

  sseResponse.write(`event: message\ndata: ${JSON.stringify(serverPush)}\n\n`);

  const pushMessage = await waitForMessage(
    stdoutMessages,
    (message) => message.method === "notifications/tools/list_changed",
  );

  assert.deepEqual(pushMessage, serverPush);

  const postRequest = requests.find((request) => request.method === "POST");
  const getRequest = requests.find((request) => request.method === "GET");

  assert.notEqual(postRequest, undefined);
  assert.notEqual(getRequest, undefined);
  assert.equal(postRequest.authorization, `Bearer ${workspaceAuthToken}`);
  assert.equal(getRequest.authorization, `Bearer ${workspaceAuthToken}`);
  assert.equal(getRequest.sessionId, sessionId);
  assert.ok(
    requests.some(
      (request) => request.method === "POST" && request.body?.method === "resources/list",
    ),
    "resources/list is forwarded over POST",
  );
  assert.ok(
    requests.some(
      (request) => request.method === "POST" && request.body?.method === "resources/read",
    ),
    "resources/read is forwarded over POST",
  );
  assert.equal(stderr, "");

  child.stdin.end();
});

function collectJsonLines(stream) {
  const messages = [];
  let buffer = "";

  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/u);
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (line.trim().length > 0) {
        messages.push(JSON.parse(line));
      }
    }
  });

  return messages;
}

async function waitForMessage(messages, predicate) {
  await waitFor(() => messages.some(predicate));

  const message = messages.find(predicate);
  assert.notEqual(message, undefined);
  return message;
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return;
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }

  assert.fail("Timed out waiting for bridge test condition.");
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

async function readRequestBody(request) {
  const chunks = [];

  for await (const chunk of request) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}
