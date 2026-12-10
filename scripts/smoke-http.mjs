import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const url = process.argv[2];
assert.ok(url, 'usage: node scripts/smoke-http.mjs MCP_URL');
const headers = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};
let id = 0;
async function rpc(method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  const session = response.headers.get('mcp-session-id');
  if (session) headers['mcp-session-id'] = session;
  const raw = await response.text();
  assert.equal(response.status, 200, `HTTP status for ${method}`);
  const data = response.headers.get('content-type')?.includes('text/event-stream')
    ? raw
        .split('\n')
        .find((line) => line.startsWith('data:'))
        ?.slice(5)
        .trim()
    : raw;
  const reply = JSON.parse(data);
  assert.equal(reply.id, id);
  assert.equal(reply.error, undefined, `RPC error for ${method}`);
  return reply.result;
}

try {
  const initialized = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'container-smoke', version: '1' },
  });
  headers['MCP-Protocol-Version'] = initialized.protocolVersion;
  const notification = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    signal: AbortSignal.timeout(10000),
  });
  await notification.arrayBuffer();
  assert.equal(notification.status, 202);
  const result = await rpc('tools/list', {});
  const catalog = JSON.parse(
    await readFile(new URL('../docs/tools.json', import.meta.url), 'utf8')
  );
  assert.deepEqual(
    result.tools.map(({ name }) => name).sort(),
    catalog.map(({ name }) => name).sort()
  );
  const { resources } = await rpc('resources/list', {});
  assert.equal(resources.length, 4);
  for (const resource of resources) {
    const read = await rpc('resources/read', { uri: resource.uri });
    assert.ok(read.contents[0].text.length > 100);
  }
  const plan = await rpc('tools/call', {
    name: 'integrations_hub_delete_developer_account',
    arguments: { partner_id: 3, mode: 'plan' },
  });
  assert.equal(plan.structuredContent.applied, false);
  const refused = await rpc('tools/call', {
    name: 'integrations_hub_list_developer_accounts',
    arguments: {},
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.status, 401);
  const hostile = await fetch(url, {
    method: 'POST',
    headers: { ...headers, Origin: 'https://hostile.example' },
    body: '{}',
    signal: AbortSignal.timeout(10000),
  });
  await hostile.arrayBuffer();
  assert.equal(hostile.status, 403);
  console.log(
    `MCP initialize, ${result.tools.length} tools, ${resources.length} resources, plan and identity/origin refusals passed`
  );
} finally {
  if (headers['mcp-session-id']) {
    const response = await fetch(url, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(10000),
    });
    await response.arrayBuffer();
    assert.equal(response.status, 200, 'session cleanup');
    const stale = await fetch(url, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(10000),
    });
    await stale.arrayBuffer();
    assert.equal(stale.status, 404, 'deleted session must not be reusable');
  }
}
