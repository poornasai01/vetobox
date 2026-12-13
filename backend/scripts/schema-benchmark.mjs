import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getEncoding } from 'js-tiktoken';
import { MockToolRegistry } from '../src/tools/mock-tool-registry.ts';
import { getCanonicalToolIds } from '../src/tools/tool-catalog.ts';
import { createVetoBoxMcpServer } from '../src/mcp/mcp-server.ts';
import { createMcpServiceHandlers } from '../src/mcp/mcp-service-handlers.ts';
import { SqliteDatabase } from '../src/persistence/sqlite-database.ts';
import { createPersistentExecutionEngine } from '../src/persistence/persistent-execution-engine.ts';

const registry = new MockToolRegistry();
const allowedToolIds = getCanonicalToolIds(registry);
const catalog = [...allowedToolIds].sort().map(id => {
  const tool = registry.describe(id);
  assert.ok(tool, `Missing definition: ${id}`);
  return tool;
});
assert.equal(catalog.length, 12);
const cases = [
  { name: 'refund', query: 'billing read invoice get charge find duplicate charges preview refund issue refund', required: ['billing.get_charge','billing.find_duplicate_charges','billing.preview_refund','billing.issue_refund'] },
  { name: 'deletion', query: 'database search customers preview delete records inactive', required: ['database.search_customers','database.preview_delete','database.delete_records'] },
  { name: 'notification', query: 'database search inactive customers email draft preview send bulk notification', required: ['database.search_customers','email.draft_notification','email.preview_notification','email.send_bulk_notification'] },
];
const encoding = getEncoding('o200k_base');
const count = value => encoding.encode(JSON.stringify(value)).length;
const db = new SqliteDatabase({path: ':memory:'});
const services = createPersistentExecutionEngine(db);
const server = createVetoBoxMcpServer(createMcpServiceHandlers({
  engine: services.engine, repository: services.repository,
  resolveScope: () => ({sessionId: 'schema-benchmark', allowedToolIds}),
}));
const client = new Client({name: 'schema-benchmark', version: '1.0.0'});
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
try {
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(t => t.name).sort(), ['discover_tools','execute_guarded_script','get_execution_status']);
  // Normalize the hypothetical direct catalog to the MCP descriptor shape.
  // Preserve actual input/output contracts; no artificial catalog padding.
  const directTools = catalog.map(t => ({name: t.id, description: t.description, inputSchema: t.argumentSchema, outputSchema: t.resultSchema, annotations: {readOnlyHint: t.risk === 'read'}}));
  const fullCatalogTokens = count(directTools);
  const primitiveTokens = count(listed.tools);
  const measurements = [];
  for (const task of cases) {
    const args = {query: task.query, limit: 10};
    const response = await client.callTool({name: 'discover_tools', arguments: args});
    assert.notEqual(response.isError, true);
    const payload = response.structuredContent;
    assert.ok(Array.isArray(payload?.tools));
    const ids = payload.tools.map(t => t.id);
    for (const id of task.required) assert.ok(ids.includes(id), `${task.name}: missing ${id}`);
    assert.ok(ids.every(id => allowedToolIds.has(id)));
    assert.equal(payload.returnedCount, ids.length);
    measurements.push({name: task.name, query: args, requiredToolIds: task.required, returnedToolIds: ids,
      discoveryPayloadTokens: count(payload), discoveryFullResultTokens: count(response),
      discoveryCallTokens: count({name: 'discover_tools', arguments: args}),
      schemaPlusDiscoveryPayloadTokens: primitiveTokens + count(payload),
      schemaPlusFullDiscoveryResultTokens: primitiveTokens + count(response), response});
  }
  const report = {version: 1, tokenizer: 'js-tiktoken@1.0.21 / o200k_base', serialization: 'compact JSON, separately encoded components',
    scope: 'Schema and discovery context only; excludes model prompts, generated code, tool execution results, human wait and provider-specific framing. Direct catalog is a hypothetical MCP representation; not a separately deployed server.',
    catalogSize: catalog.length, primitiveCount: listed.tools.length, fullCatalogTokens, primitiveTokens,
    upfrontReductionPercent: 100 * (1 - primitiveTokens / fullCatalogTokens), catalog, directTools, primitives: listed.tools, measurements};
  const dir = fileURLToPath(new URL('../../benchmarks/', import.meta.url));
  mkdirSync(dir, {recursive: true});
  writeFileSync(`${dir}/schema-context.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({catalogSize: report.catalogSize, primitiveCount: report.primitiveCount, fullCatalogTokens, primitiveTokens, upfrontReductionPercent: report.upfrontReductionPercent, measurements: measurements.map(({response, ...m}) => m)}, null, 2));
} finally {
  try { await client.close(); } finally {
    try { await server.close(); } finally { services.dispose(); db.close(); }
  }
}
