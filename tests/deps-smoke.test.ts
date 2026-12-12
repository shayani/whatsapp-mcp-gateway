// Smoke test de compatibilidade das APIs novas (openai v7, groq v1, zod v4, MCP SDK).
import assert from 'node:assert/strict';
import { z } from 'zod';
import OpenAI from 'openai';
import { Groq } from 'groq-sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

let pass = 0;
const ok = (name: string) => { pass++; console.log('ok -', name); };

// --- zod v4: schemas usados no projeto (api.ts / auth.ts / tools.ts) ---
{
  const querySchema = z.object({
    search: z.string().optional(),
    limit: z.coerce.number().optional().default(100),
    offset: z.coerce.number().optional().default(0)
  });
  const parsed = querySchema.parse({ search: 'x' });
  assert.equal(parsed.limit, 100);
  assert.equal(parsed.offset, 0);
  ok('zod v4: z.coerce.number().optional().default() mantém coerção e defaults');

  const phone = z.object({ phoneNumber: z.string().min(8).max(20) });
  assert.equal(phone.safeParse({ phoneNumber: '5599999999999' }).success, true);
  assert.equal(phone.safeParse({ phoneNumber: '123' }).success, false);
  ok('zod v4: string().min().max() valida e rejeita como antes');

  const enumSchema = z.object({ order: z.enum(['desc', 'asc']).optional().default('desc') });
  assert.equal(enumSchema.parse({}).order, 'desc');
  assert.equal(enumSchema.safeParse({ order: 'x' }).success, false);
  ok('zod v4: z.enum + default');

  const pre = z.preprocess((val) => val === 'true' || val === true, z.boolean()).optional();
  assert.equal(pre.parse('true'), true);
  assert.equal(pre.parse('false'), false);
  ok('zod v4: z.preprocess boolean (query refresh)');

  assert.equal(typeof z.object({ a: z.string().describe('doc') }), 'object');
  ok('zod v4: .describe() disponível para MCP');
}

// --- openai v7: superfície de API usada (transcriptions + chat.completions) ---
{
  const openai = new OpenAI({ apiKey: 'sk-smoke', maxRetries: 0 });
  assert.equal(typeof openai.audio.transcriptions.create, 'function');
  assert.equal(typeof openai.chat.completions.create, 'function');
  assert.equal(openai.apiKey, 'sk-smoke');
  ok('openai v7: instanciação + audio.transcriptions.create + chat.completions.create');
}

// --- groq-sdk v1: quase-acompanha openai; verifica superfície equivalente ---
{
  const groq = new Groq({ apiKey: 'gsk-smoke', maxRetries: 0 });
  assert.equal(typeof groq.audio.transcriptions.create, 'function');
  assert.equal(typeof groq.chat.completions.create, 'function');
  ok('groq-sdk v1: audio.transcriptions.create + chat.completions.create');
}

// --- MCP SDK: McpServer + registerTool com schema zod v4 ---
{
  const server = new McpServer({ name: 'smoke', version: '0.0.0' });
  assert.equal(typeof server.registerTool, 'function');
  assert.equal(typeof server.connect, 'function');
  server.registerTool(
    'smoke_tool',
    { title: 'Smoke', description: 'teste', inputSchema: { limit: z.number().optional().default(5) } },
    async ({ limit }) => ({ content: [{ type: 'text', text: String(limit) }] })
  );
  ok('MCP SDK 1.32: registerTool aceita inputSchema zod v4');
}

console.log(`\n# smoke: ${pass} verificações OK`);
