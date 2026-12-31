// End-to-end: runs the real server as a separate process and talks to it only over HTTP, MCP and
// WebSocket, the way agents and browsers do. Covers what the unit tests can't: the express, MCP SDK
// and ws wiring that dependency updates are most likely to break.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ClientMessage, ServerMessage } from '../src/shared/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_KEY = 'e2e-test-host-key'; // only ever used by the throwaway server below
const MAX_TICKS = 60;

let port = 0;
let server: Proc;
const running = new Set<Proc>();

// ---------------------------------------------------------------- helpers

interface Proc { name: string; child: ChildProcess; output: string }

/** Runs a TypeScript entry point in its own process, keeping its output for assertions and failures. */
function run(name: string, script: string, args: string[] = [], env: NodeJS.ProcessEnv = {}): Proc {
  const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], {
    cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const p: Proc = { name, child, output: '' };
  child.stdout!.on('data', (d) => { p.output += d; });
  child.stderr!.on('data', (d) => { p.output += d; });
  running.add(p);
  return p;
}

const alive = (p: Proc) => p.child.exitCode === null && p.child.signalCode === null;

async function stop(p: Proc) {
  running.delete(p);
  if (!alive(p)) return;
  const exited = new Promise((r) => p.child.once('exit', r));
  p.child.kill();
  await exited;
}

/** Polls until `check` returns something truthy. Fails early, with its output, if a process has died. */
async function until<T>(what: string, check: () => T | undefined | false | null, timeoutMs = 15_000): Promise<T> {
  const giveUp = Date.now() + timeoutMs;
  for (;;) {
    const v = check();
    if (v) return v;
    const dead = [...running].find((p) => !alive(p));
    const logs = () => [...running].map((p) => `--- ${p.name}\n${p.output.slice(-2000)}`).join('\n');
    if (dead) assert.fail(`${dead.name} exited while waiting for ${what}\n${logs()}`);
    if (Date.now() > giveUp) assert.fail(`timed out waiting for ${what}\n${logs()}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port: p } = s.address() as AddressInfo; s.close(() => resolve(p)); });
});

/** Plain http.request, because fetch won't let us forge a Host header. */
const request = (method: string, urlPath: string, headers: Record<string, string> = {}, body?: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });

const wsUrl = () => `ws://127.0.0.1:${port}/ws`;

/** A viewer connection that records everything the server sends it. */
async function viewer(hello?: ClientMessage) {
  const ws = new WebSocket(wsUrl());
  const messages: ServerMessage[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
  if (hello) send(hello);
  return {
    ws, messages, send,
    /** First message of a type that also passes `ok`. */
    next: <T extends ServerMessage['type']>(type: T, ok: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true, timeoutMs?: number) =>
      until(`"${type}" message`, () =>
        messages.find((m): m is Extract<ServerMessage, { type: T }> => m.type === type && ok(m as Extract<ServerMessage, { type: T }>)), timeoutMs),
  };
}

const asHost: ClientMessage = { type: 'hello', role: 'host', key: HOST_KEY };

/** HTTP status a WebSocket upgrade is refused with, or 101 if it's accepted. */
const upgradeStatus = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
  const ws = new WebSocket(wsUrl(), { headers });
  ws.once('open', () => { ws.close(); resolve(101); });
  ws.once('unexpected-response', (req, res) => { resolve(res.statusCode!); req.destroy(); });
  ws.on('error', reject); // no effect once resolved
});

async function agent() {
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return { isError: !!res.isError, text: (res.content as { text: string }[])[0].text };
  };
  return { client, call };
}

// ---------------------------------------------------------------- lifecycle

before(async () => {
  port = await freePort();
  server = run('server', 'src/server/index.ts', [], {
    PORT: String(port), HOST: '127.0.0.1', PUBLIC_URL: `http://127.0.0.1:${port}`, ALLOWED_HOSTS: '', MAX_SESSIONS: '',
    HOST_KEY, SEED: '1', GRID_RADIUS: '24', MAX_TICKS: String(MAX_TICKS),
    MIN_TICK_MS: '0', TURN_TIMEOUT_MS: '10000',
  });
  await until('the server to listen', () => server.output.includes('Listening'), 30_000);
});

after(async () => { await Promise.all([...running].map(stop)); });

// ---------------------------------------------------------------- tests (they share one server, in order)

test('serves the viewer page and its bundle', async () => {
  const page = await request('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.body, /app\.js/);
  assert.equal((await request('GET', '/app.js')).status, 200, 'run build:viewer first');
});

test('HTTP: foreign Host or Origin gets 403', async () => {
  for (const [method, url] of [['GET', '/'], ['POST', '/mcp']]) {
    assert.equal((await request(method, url, { Host: `evil.example:${port}` })).status, 403, `${method} ${url} rebound Host`);
    assert.equal((await request(method, url, { Origin: 'https://evil.example' })).status, 403, `${method} ${url} cross-site Origin`);
  }
  assert.equal((await request('GET', '/', { Origin: `http://localhost:${port}` })).status, 200);
});

test('MCP: requests without a valid session are refused', async () => {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal((await request('POST', '/mcp', headers, body)).status, 400, 'no session');
  assert.equal((await request('POST', '/mcp', { ...headers, 'Mcp-Session-Id': 'nope' }, body)).status, 404, 'unknown session');
  assert.equal((await request('POST', '/mcp', headers, '{not json')).status, 400, 'malformed JSON');
  assert.equal((await request('POST', '/mcp', headers, JSON.stringify('x'.repeat(70_000)))).status, 413, 'oversized body');
});

test('WebSocket: foreign Host or Origin is refused at the upgrade', async () => {
  // 401 is what ws answers when verifyClient says no.
  assert.equal(await upgradeStatus({ Origin: 'https://evil.example' }), 401);
  assert.equal(await upgradeStatus({ Host: `evil.example:${port}` }), 401);
  assert.equal(await upgradeStatus({ Origin: `http://localhost:${port}` }), 101);
});

test('WebSocket: host commands need the host key', async () => {
  const v = await viewer({ type: 'hello', role: 'host', key: 'wrong-key' });
  await v.next('error', (m) => /Invalid host key/.test(m.message));
  v.send({ type: 'host', cmd: 'addBot' });
  await v.next('error', (m) => /need the host key/.test(m.message));
  v.send({ type: 'hello', role: 'player', token: 'wrong-token' });
  await v.next('error', (m) => /Unknown player link/.test(m.message));
  assert.ok(!v.messages.some((m) => m.type === 'welcome'), 'must not be let in');
  v.ws.close();

  const host = await viewer(asHost);
  const w = await host.next('welcome');
  assert.equal(w.role, 'host');
  assert.equal(w.snapshot.proxies.length, 0, 'the refused addBot must not have run');
  host.ws.close();
});

test('WebSocket: an oversized message closes that socket, not the server', async () => {
  const v = await viewer();
  const closed = new Promise<number>((r) => v.ws.once('close', r));
  v.ws.send('x'.repeat(17 * 1024));
  assert.equal(await closed, 1009);
  assert.equal((await request('GET', '/')).status, 200);
});

test('MCP: join, act too early, and reclaim a proxy after a reconnect', async () => {
  const a = await agent();
  assert.ok((await a.client.listTools()).tools.some((t) => t.name === 'move'));
  assert.ok((await a.call('status')).isError, 'status before joining');
  const joined = JSON.parse((await a.call('join', { name: 'Phoenix' })).text);
  assert.equal(joined.joined_as, 'Phoenix');
  const early = await a.call('wait');
  assert.ok(early.isError && /not started/.test(early.text), early.text);
  assert.ok((await a.call('move', { direction: 'UP', distance: 1 })).isError, 'arguments are validated');
  await a.client.close();

  const b = await agent();
  const again = JSON.parse((await b.call('join', { name: 'Phoenix', rejoin_token: joined.rejoin_token })).text);
  assert.equal(again.rejoin_token, joined.rejoin_token);
  await b.client.close();

  // Clear the lobby for the match below.
  const host = await viewer(asHost);
  const { snapshot } = await host.next('welcome');
  assert.deepEqual(snapshot.proxies.map((p) => p.name), ['Phoenix'], 'rejoining must not add a second proxy');
  host.send({ type: 'host', cmd: 'kick', proxyId: snapshot.proxies[0].id });
  await host.next('state', (s) => s.proxies.length === 0);
  host.ws.close();
});

test('two example bots play a full match over MCP', { timeout: 90_000 }, async () => {
  const host = await viewer(asHost);
  const names = ['Rover', 'Scout'];
  const bots = names.map((n) => run(n, 'scripts/bot.ts', ['--name', n, '--url', `http://127.0.0.1:${port}/mcp`]));

  const lobby = await host.next('state', (s) => s.proxies.length === 2, 30_000);
  assert.deepEqual(lobby.proxies.map((p) => p.name).sort(), names);

  // Watch as one of the players too.
  const rover = lobby.proxies.find((p) => p.name === 'Rover')!;
  const { playerLinks } = await host.next('links', (l) => rover.id in l.playerLinks);
  const token = new URL(playerLinks[rover.id]).searchParams.get('player')!;
  const player = await viewer({ type: 'hello', role: 'player', token });
  const w = await player.next('welcome');
  assert.equal(w.proxyId, rover.id);
  assert.equal(w.playerLinks, undefined, "players must not get each other's links");

  host.send({ type: 'host', cmd: 'start' });
  const end = await host.next('state', (s) => s.phase === 'finished', 60_000);

  assert.ok(end.tick > 1 && end.tick <= MAX_TICKS + 1, `ended on tick ${end.tick}`);
  for (const p of end.proxies) {
    assert.ok(p.placement, `${p.name} has a placement`);
    assert.equal(p.stats!.timeouts, 0, `${p.name} acted every tick`);
    assert.ok(p.stats!.hexesMoved > 0, `${p.name} moved`);
  }
  for (const b of bots) await until(`${b.name} to report the result`, () => /match over, placement \d/.test(b.output));

  // The player's feed followed the match without giving away the opponent.
  await player.next('state', (s) => s.phase === 'finished');
  const during = player.messages.filter((m) => m.type === 'state' && m.phase === 'running');
  assert.ok(during.length > 0);
  for (const s of during) {
    if (s.type !== 'state') continue;
    const foe = s.proxies.find((p) => p.id !== rover.id)!;
    assert.equal(foe.energy, undefined, 'opponent energy is hidden');
    assert.equal(foe.stats, undefined, 'opponent stats are hidden');
    if (foe.pos) assert.notEqual(foe.seenTick, undefined, 'opponent position only from a sighting');
  }

  player.ws.close();
  host.ws.close();
  await Promise.all(bots.map(stop));
  assert.ok(alive(server), 'server is still up');
});
