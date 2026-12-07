import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Secrets, sha256 } from '../src/crypto.ts';
import { openDatabase } from '../src/db.ts';
import { devFixtures, devLoginEnabled } from '../src/dev-web.ts';
import type { Directory } from '../src/directory.ts';
import { GuildStore } from '../src/guilds.ts';
import type { MemberSnapshot } from '../src/permissions.ts';
import { MAX_FORM_BYTES, SESSION_COOKIE, STATE_COOKIE, createWebApp, type WebDeps } from '../src/web/app.ts';
import { checkOAuthState } from '../src/web/oauth.ts';
import { SessionStore } from '../src/web/sessions.ts';

const PUBLIC = 'https://devin.example.com';
const G = '900000000000000001';
const USER = '100000000000000001';
const SETTINGS_ROLE = '300000000000000009';

type Call = { url: string; method: string };

function setup(
  memberOf: MemberSnapshot | null = { id: USER, name: 'Dev', roleIds: [G], isAdmin: true, canManageGuild: true },
  mcp?: WebDeps['mcp']
) {
  const db = openDatabase(':memory:');
  const guilds = new GuildStore(db);
  const secrets = new Secrets('test-master-key-test-master-key-1234');
  const calls: Call[] = [];
  const responses = new Map<string, { status: number; body: unknown }>();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    const hit = responses.get(`${method} ${new URL(url).pathname}`);
    if (!hit) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(hit.body), { status: hit.status });
  }) as typeof fetch;
  const { identity } = devFixtures(G);
  const state = { member: memberOf, visible: ['400000000000000001', '400000000000000003'] };
  const directory: Directory = {
    hasGuild: (id) => id === G,
    guildName: () => 'Test server',
    member: async (id, userId) => (id === G && userId === USER ? state.member : null),
    roles: async () => [
      { id: G, name: '@everyone', color: 0, position: 0, managed: false },
      { id: SETTINGS_ROLE, name: 'Mods', color: 0, position: 1, managed: false }
    ],
    channels: async () => [
      { id: '400000000000000001', name: 'general', kind: 'text', category: null, position: 0 },
      { id: '400000000000000003', name: 'bug-reports', kind: 'forum', category: 'Community', position: 1 }
    ],
    visibleChannels: async () => state.visible
  };
  const app = createWebApp({
    publicUrl: PUBLIC,
    discordClientId: '123',
    discordClientSecret: 'client-secret',
    botPermissions: 1n,
    devinApiUrl: 'https://devin.test',
    secrets,
    guilds,
    sessions: new SessionStore(db),
    directory,
    fetch: fetchImpl,
    mcp,
    devLogin: { ...identity, guilds: [{ ...identity.guilds[0], id: G }] }
  });
  const request = (path: string, init: RequestInit = {}) => app.request(`${PUBLIC}${path}`, init);
  return { app, db, guilds, secrets, calls, responses, state, directory, request };
}

function cookie(res: Response, name: string) {
  const found = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return found?.split(';')[0] ?? null;
}

async function signIn(t: ReturnType<typeof setup>) {
  const res = await t.request('/auth/dev');
  const session = cookie(res, SESSION_COOKIE);
  assert.ok(session);
  const page = await (await t.request(`/g/${G}/channels`, { headers: { cookie: session } })).text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page)?.[1];
  assert.ok(csrf);
  return { session, csrf };
}

function post(t: ReturnType<typeof setup>, path: string, session: string, form: Record<string, string>, origin = PUBLIC) {
  return t.request(path, {
    method: 'POST',
    headers: { cookie: session, origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form)
  });
}

test('checkOAuthState needs a matching, signed state', () => {
  assert.equal(checkOAuthState('abc', 'abc'), true);
  assert.equal(checkOAuthState('abc', 'abd'), false);
  assert.equal(checkOAuthState(undefined, 'abc'), false);
  assert.equal(checkOAuthState(false, 'abc'), false);
  assert.equal(checkOAuthState('abc', null), false);
});

test('Discord sign-in sets a state cookie and rejects a callback with the wrong state', async () => {
  const t = setup();
  const login = await t.request('/auth/login');
  assert.equal(login.status, 302);
  const location = new URL(login.headers.get('location')!);
  assert.equal(location.origin, 'https://discord.com');
  assert.equal(location.searchParams.get('scope'), 'identify guilds');
  assert.equal(location.searchParams.get('prompt'), null);
  assert.equal(location.searchParams.get('redirect_uri'), `${PUBLIC}/auth/callback`);
  const state = location.searchParams.get('state')!;
  const raw = login.headers.getSetCookie().find((c) => c.startsWith(`${STATE_COOKIE}=`))!;
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /Secure/);
  assert.match(raw, /SameSite=Lax/);
  const stateCookie = raw.split(';')[0];

  const forged = await t.request(`/auth/callback?code=c&state=${state}x`, { headers: { cookie: stateCookie } });
  assert.equal(forged.status, 400);
  const noCookie = await t.request(`/auth/callback?code=c&state=${state}`);
  assert.equal(noCookie.status, 400);
  assert.equal(t.calls.length, 0);

  t.responses.set('POST /api/v10/oauth2/token', { status: 200, body: { access_token: 'at', token_type: 'Bearer' } });
  t.responses.set('GET /api/v10/users/@me', { status: 200, body: { id: USER, username: 'dev', avatar: null } });
  t.responses.set('GET /api/v10/users/@me/guilds', { status: 200, body: [{ id: G, name: 'Test', icon: null, owner: false, permissions: '0' }] });
  const ok = await t.request(`/auth/callback?code=c&state=${state}`, { headers: { cookie: stateCookie } });
  assert.equal(ok.status, 302);
  const session = ok.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
  assert.match(session, /HttpOnly/);
  assert.match(session, /Secure/);
  assert.match(session, /SameSite=Lax/);
  const picker = await (await t.request('/', { headers: { cookie: session.split(';')[0] } })).text();
  assert.match(picker, /Configure/);
});

test('Add to Discord goes through the callback and lands on the new server', async () => {
  const t = setup();
  const invite = await t.request(`/auth/invite?guild=${G}`);
  assert.equal(invite.status, 302);
  const location = new URL(invite.headers.get('location')!);
  assert.equal(location.origin, 'https://discord.com');
  assert.equal(location.searchParams.get('scope'), 'bot applications.commands identify guilds');
  assert.equal(location.searchParams.get('response_type'), 'code');
  assert.equal(location.searchParams.get('redirect_uri'), `${PUBLIC}/auth/callback`);
  assert.equal(location.searchParams.get('permissions'), '1');
  assert.equal(location.searchParams.get('guild_id'), G);
  assert.equal(location.searchParams.get('disable_guild_select'), 'true');
  const state = location.searchParams.get('state')!;
  const stateCookie = cookie(invite, STATE_COOKIE)!;
  assert.ok(stateCookie);

  const any = new URL((await t.request('/auth/invite?guild=nope')).headers.get('location')!);
  assert.equal(any.searchParams.get('guild_id'), null);

  const cancelled = await t.request(`/auth/callback?error=access_denied&state=${state}`, { headers: { cookie: stateCookie } });
  assert.equal(cancelled.status, 400);
  assert.equal(t.calls.length, 0);

  t.responses.set('POST /api/v10/oauth2/token', { status: 200, body: { access_token: 'at', token_type: 'Bearer' } });
  t.responses.set('GET /api/v10/users/@me', { status: 200, body: { id: USER, username: 'dev', avatar: null } });
  t.responses.set('GET /api/v10/users/@me/guilds', { status: 200, body: [{ id: G, name: 'Test', icon: null, owner: true, permissions: '0' }] });
  const ok = await t.request(`/auth/callback?code=c&state=${state}&guild_id=${G}&permissions=1`, { headers: { cookie: stateCookie } });
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get('location'), `/g/${G}/devin`);
  assert.ok(cookie(ok, SESSION_COOKIE));
});

test('forms are rejected without the CSRF token or from another origin', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const path = `/g/${G}/channels`;
  assert.equal((await post(t, path, session, { allowed: '400000000000000001' })).status, 403);
  assert.equal((await post(t, path, session, { _csrf: 'wrong', allowed: '400000000000000001' })).status, 403);
  assert.equal((await post(t, path, session, { _csrf: csrf }, 'https://evil.example')).status, 403);
  assert.equal((await post(t, '/auth/logout', '', { _csrf: csrf })).status, 403);
  assert.deepEqual(t.guilds.allowedChannels(G), []);
  const ok = await post(t, path, session, { _csrf: csrf, allowed: '400000000000000001', task_channel: '' });
  assert.equal(ok.status, 302);
  assert.deepEqual(t.guilds.allowedChannels(G), ['400000000000000001']);
  assert.equal(t.guilds.auditLog(G)[0].action, 'channels.update');
});

function trackedBody(chunks: number, chunkSize = 16 * 1024) {
  const read = { chunks: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (read.chunks >= chunks) return controller.close();
      read.chunks++;
      controller.enqueue(new Uint8Array(chunkSize).fill(97));
    }
  });
  return { body, read };
}

test('anonymous and cross-origin POSTs are rejected before the body is read', async () => {
  const t = setup();
  const anonymous = trackedBody(1000);
  const res = await t.request('/anything', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: anonymous.body,
    duplex: 'half'
  } as RequestInit);
  assert.equal(res.status, 403);
  assert.ok(anonymous.read.chunks <= 1, `read ${anonymous.read.chunks} chunks`);

  const { session } = await signIn(t);
  const foreign = trackedBody(1000);
  const cross = await t.request(`/g/${G}/channels`, {
    method: 'POST',
    headers: { cookie: session, origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
    body: foreign.body,
    duplex: 'half'
  } as RequestInit);
  assert.equal(cross.status, 403);
  assert.ok(foreign.read.chunks <= 1, `read ${foreign.read.chunks} chunks`);
});

test('signed-in forms over the size limit are refused without being parsed', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const path = `/g/${G}/channels`;
  const big = await post(t, path, session, { _csrf: csrf, allowed: '1'.repeat(MAX_FORM_BYTES) });
  assert.equal(big.status, 413);

  const streamed = trackedBody(1000);
  const chunked = await t.request(path, {
    method: 'POST',
    headers: { cookie: session, origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    body: streamed.body,
    duplex: 'half'
  } as RequestInit);
  assert.equal(chunked.status, 413);
  assert.ok(streamed.read.chunks <= MAX_FORM_BYTES / (16 * 1024) + 2, `read ${streamed.read.chunks} chunks`);
  assert.deepEqual(t.guilds.allowedChannels(G), []);

  const ok = await post(t, path, session, { _csrf: csrf, allowed: '400000000000000001', task_channel: '' });
  assert.equal(ok.status, 302);
});

test('MCP request bodies are size-capped before the handler reads them', async () => {
  let called = 0;
  const t = setup(undefined, async () => {
    called++;
    return new Response('{}');
  });
  const big = await t.request('/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
    body: 'x'.repeat(256 * 1024 + 1)
  });
  assert.equal(big.status, 413);
  assert.equal(called, 0);
  const small = await t.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer x' }, body: '{}' });
  assert.equal(small.status, 200);
  assert.equal(called, 1);
});

test('server pages are checked against the live member, not the OAuth list', async () => {
  const t = setup();
  const { session } = await signIn(t);
  const page = (path: string) => t.request(path, { headers: { cookie: session } });
  assert.equal((await page(`/g/${G}/permissions`)).status, 200);

  t.state.member = { id: USER, name: 'Dev', roleIds: [G], isAdmin: false, canManageGuild: true };
  assert.equal((await page(`/g/${G}/devin`)).status, 200);

  t.state.member = { id: USER, name: 'Dev', roleIds: [G, SETTINGS_ROLE], isAdmin: false, canManageGuild: false };
  assert.equal((await page(`/g/${G}/devin`)).status, 403);
  t.guilds.setRoleRules(G, [
    { roleId: SETTINGS_ROLE, permissions: ['settings'], limits: { maxAcu: null, tasksPerDay: null, concurrentTasks: null } }
  ]);
  assert.equal((await page(`/g/${G}/devin`)).status, 200);

  t.state.member = null;
  assert.equal((await page(`/g/${G}/devin`)).status, 403);
  assert.doesNotMatch(await (await page('/')).text(), /\/g\/900000000000000001\/devin/);
  assert.equal((await page('/g/900000000000000002/devin')).status, 404);
  assert.equal((await t.request(`/g/${G}/devin`)).status, 302);
});

test('the Administrator row saves restrictions, keeps settings and reverts to the default', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const page = await (await t.request(`/g/${G}/permissions`, { headers: { cookie: session } })).text();
  assert.match(page, /name="p_administrator" value="start_tasks"[^>]* checked/);
  assert.match(page, /name="p_administrator" value="settings"[^>]* checked disabled/);

  const saved = await post(t, `/g/${G}/permissions`, session, { _csrf: csrf, p_administrator: 'reply', acu_administrator: '10' });
  assert.equal(saved.status, 302);
  assert.deepEqual(t.guilds.roleRules(G), [
    { roleId: 'administrator', permissions: ['reply', 'settings'], limits: { maxAcu: 10, tasksPerDay: null, concurrentTasks: null } }
  ]);
  assert.equal(t.guilds.auditLog(G)[0].detail, 'Administrator: reply, settings (10 ACU)');

  const all = new URLSearchParams([
    ['_csrf', csrf],
    ...['start_tasks', 'reply', 'manage_tasks', 'merge_prs'].map((p): [string, string] => ['p_administrator', p])
  ]);
  const reverted = await t.request(`/g/${G}/permissions`, {
    method: 'POST',
    headers: { cookie: session, origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    body: all
  });
  assert.equal(reverted.status, 302);
  assert.deepEqual(t.guilds.roleRules(G), []);
});

test('every settings page explains its settings with links to the docs', async () => {
  const t = setup();
  const { session } = await signIn(t);
  const page = async (tab: string) => (await t.request(`/g/${G}/${tab}`, { headers: { cookie: session } })).text();
  const devin = await page('devin');
  assert.match(devin, /<details class="help"><summary aria-label="About the API key"/);
  assert.match(devin, /href="https:\/\/docs\.devin\.ai\/api-reference\/authentication#service-users/);
  assert.match(devin, /href="https:\/\/support\.discord\.com\/hc\/en-us\/articles\/206346498/);
  const permissions = await page('permissions');
  assert.match(permissions, /aria-label="About Manage tasks"/);
  assert.match(permissions, /aria-label="About the ACU cap"/);
  assert.match(await page('channels'), /aria-label="About allowed channels"/);
});

test('the MCP token is shown once, stored hashed, rotated and revoked', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const empty = await (await t.request(`/g/${G}/mcp`, { headers: { cookie: session } })).text();
  assert.match(empty, /No token yet/);
  assert.match(empty, /value="https:\/\/devin\.example\.com\/mcp"/);

  const created = await post(t, `/g/${G}/mcp/token`, session, { _csrf: csrf });
  assert.equal(created.status, 200);
  const token = /<code class="token">(d4d_[\w-]+)<\/code>/.exec(await created.text())?.[1];
  assert.ok(token);
  const stored = t.db.prepare('select token_hash from guild_mcp where guild_id = ?').get(G) as { token_hash: string };
  assert.notEqual(stored.token_hash, token);
  assert.equal(t.guilds.guildForMcpToken(sha256(token)), G);
  const again = await (await t.request(`/g/${G}/mcp`, { headers: { cookie: session } })).text();
  assert.ok(!again.includes(token));
  assert.match(again, new RegExp(`ends in …${token.slice(-4)}`));

  await post(t, `/g/${G}/mcp/token`, session, { _csrf: csrf });
  assert.equal(t.guilds.guildForMcpToken(sha256(token)), null);
  assert.equal((await post(t, `/g/${G}/mcp/remove`, session, { _csrf: csrf })).status, 302);
  assert.equal(t.guilds.mcpToken(G), null);
  assert.deepEqual(t.guilds.auditLog(G).map((e) => e.action), ['mcp.remove', 'mcp.token', 'mcp.token']);
});

test('MCP read and post channels are configured together with admin opt-in', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const allChannelFallback = await (await t.request(`/g/${G}/mcp`, { headers: { cookie: session } })).text();
  assert.doesNotMatch(allChannelFallback, /Channels marked "bot can't/);
  assert.match(allChannelFallback, /Reading: none ticked, so it follows the Channels tab: channels @everyone can see\./);
  t.guilds.setChannels(G, ['400000000000000001'], null);
  t.directory.channels = async () => [
    { id: '400000000000000001', name: 'general', kind: 'text', category: null, position: 0, bot: { read: false, post: true } },
    { id: '400000000000000003', name: 'bug-reports', kind: 'forum', category: 'Community', position: 1 },
    { id: '400000000000000004', name: 'dev-help', kind: 'text', category: 'Development', position: 2, bot: { read: true, post: false } }
  ];
  const page = await (await t.request(`/g/${G}/mcp`, { headers: { cookie: session } })).text();
  assert.match(page, /<h2>Channels<\/h2>/);
  assert.match(page, /<h2>What Devin can do<\/h2>/);
  assert.match(page, /name="group" value="polls" checked/);
  assert.match(page, /Reading: none ticked, so it follows the Channels tab: #general\./);
  assert.match(page, new RegExp(`action="/g/${G}/mcp/channels"`));
  assert.match(page, /name="read" value="400000000000000001"/);
  assert.match(page, /name="post" value="400000000000000001"/);
  assert.match(page, /name="read" value="400000000000000003"/);
  assert.match(page, /name="post" value="400000000000000003"/);
  assert.doesNotMatch(page, /n\/a/);
  assert.match(page, /About MCP read channels/);
  assert.match(page, /About MCP posting channels/);
  assert.match(page, /Channels Devin may read through MCP/);
  assert.match(page, /With none ticked, it follows the Allowed list on the Channels tab\. When that's empty too, it can only read channels <strong>@everyone<\/strong> can see\./);
  assert.match(page, /bot can't read here/);
  assert.match(page, /bot can't post here/);
  assert.match(page, /class="noaccess"/);
  assert.match(page, /Channels marked "bot can't…" need the bot's role to get View Channel and Read Message History \(Read\) or Send Messages \(Post\) in Discord\./);
  assert.match(page, /href="https:\/\/support\.discord\.com\/hc\/en-us\/articles\/206141927-How-is-the-permission-hierarchy-structured"/);
  assert.doesNotMatch(page, /name="read"[^>]*disabled/);
  assert.doesNotMatch(page, /name="post"[^>]*disabled/);

  const path = `/g/${G}/mcp/channels`;
  assert.equal((await post(t, path, session, { read: '400000000000000001', post: '400000000000000001' })).status, 403);
  assert.deepEqual(t.guilds.mcpReadChannels(G), []);
  assert.deepEqual(t.guilds.mcpPostChannels(G), []);

  const form = new URLSearchParams([
    ['_csrf', csrf],
    ['read', '400000000000000001'],
    ['read', '400000000000000003'],
    ['read', '400000000000000099'],
    ['post', '400000000000000001'],
    ['post', '400000000000000003'],
    ['post', '400000000000000099']
  ]);
  const saved = await t.request(path, {
    method: 'POST',
    headers: { cookie: session, origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    body: form
  });
  assert.equal(saved.status, 302);
  assert.deepEqual(t.guilds.mcpReadChannels(G), ['400000000000000001', '400000000000000003']);
  assert.deepEqual(t.guilds.mcpPostChannels(G), ['400000000000000001', '400000000000000003']);
  assert.equal(t.guilds.auditLog(G)[0].action, 'mcp.channels');
  assert.equal(t.guilds.auditLog(G)[0].detail, 'read: #general, #bug-reports; post: #general, #bug-reports');
  const savedPage = await (await t.request(`/g/${G}/mcp`, { headers: { cookie: session } })).text();
  assert.match(savedPage, /name="read" value="400000000000000001"[^>]*checked/);
  assert.match(savedPage, /name="post" value="400000000000000001"[^>]*checked/);
  assert.match(savedPage, /name="read_mode" value="custom" checked/);
  assert.match(savedPage, /name="post_mode" value="custom" checked/);

  const tools = await t.request(`/g/${G}/mcp/tools`, {
    method: 'POST',
    headers: { cookie: session, origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams([['_csrf', csrf], ['group', 'post'], ['group', 'reactions'], ['group', 'threads'], ['group', 'nope']])
  });
  assert.equal(tools.status, 302);
  assert.deepEqual(t.guilds.mcpDisabledGroups(G), ['manage', 'polls', 'ping']);
  assert.equal(t.guilds.auditLog(G)[0].action, 'mcp.tools');
  assert.equal(t.guilds.auditLog(G)[0].detail, 'off: Edit and delete its own posts, Polls, Ping the requester');
  const toolsPage = await (await t.request(`/g/${G}/mcp`, { headers: { cookie: session } })).text();
  assert.match(toolsPage, /name="group" value="post" checked/);
  assert.doesNotMatch(toolsPage, /name="group" value="polls" checked/);

  const botMode = new URLSearchParams([
    ['_csrf', csrf],
    ['read_mode', 'bot'],
    ['post_mode', 'bot'],
    ['read', '400000000000000001']
  ]);
  const switched = await t.request(path, {
    method: 'POST',
    headers: { cookie: session, origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    body: botMode
  });
  assert.equal(switched.status, 302);
  assert.deepEqual(t.guilds.mcpModes(G), { read: 'bot', post: 'bot' });
  assert.deepEqual(t.guilds.mcpReadChannels(G), ['400000000000000001']);
  assert.equal(
    t.guilds.auditLog(G)[0].detail,
    "read: wherever the bot's Discord permissions allow; post: wherever the bot's Discord permissions allow"
  );
  const botPage = await (await t.request(`/g/${G}/mcp`, { headers: { cookie: session } })).text();
  assert.match(botPage, /name="read_mode" value="bot" checked/);
  assert.match(botPage, /name="post_mode" value="bot" checked/);
  assert.match(botPage, /Reading: every channel the bot can read in Discord\. The Read ticks are kept but not used\./);

  await post(t, path, session, { _csrf: csrf, read_mode: 'everything', post_mode: 'bot' });
  assert.deepEqual(t.guilds.mcpModes(G), { read: 'custom', post: 'bot' });
});

test('/mcp skips the cookie session and CSRF checks but needs a token', async () => {
  const t = setup();
  const res = await t.request('/mcp', { method: 'POST', body: '{}' });
  assert.equal(res.status, 404);
});

test('the Devin key is checked, stored encrypted and only shown as a hint', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const form = { _csrf: csrf, api_key: 'cog_live_secret_4f2a', org_id: 'org-1', repos: 'acme/app', user_map: '', instructions: '' };

  t.responses.set('GET /v3/self', { status: 401, body: {} });
  const rejected = await post(t, `/g/${G}/devin`, session, form);
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /rejected this API key/);
  assert.equal(t.guilds.isConfigured(G), false);

  t.responses.set('GET /v3/self', { status: 200, body: { principal_type: 'service_user', org_id: 'org-1' } });
  t.responses.set('GET /v3/organizations/org-1/sessions', { status: 200, body: { items: [] } });
  assert.equal((await post(t, `/g/${G}/devin`, session, form)).status, 302);
  assert.ok(t.calls.every((call) => call.method === 'GET'));
  assert.equal(t.guilds.isConfigured(G), true);
  assert.doesNotMatch(JSON.stringify(t.db.prepare('select * from guild_devin').all()), /cog_live/);
  assert.equal(t.secrets.decrypt(t.guilds.devin(G)!.apiKeyEncrypted, G), 'cog_live_secret_4f2a');

  const page = await (await t.request(`/g/${G}/devin`, { headers: { cookie: session } })).text();
  assert.match(page, /set, ends in …4f2a/);
  assert.doesNotMatch(page, /cog_live/);
  assert.doesNotMatch(page, /Devin rejected the saved key/);
  assert.doesNotMatch(JSON.stringify(t.guilds.auditLog(G)), /cog_live/);

  const updatedAt = t.guilds.devin(G)!.updatedAt;
  t.guilds.setDevinKeyRejected(G, true, Date.UTC(2026, 11, 7, 13, 14, 21));
  assert.equal(t.guilds.devin(G)!.updatedAt, updatedAt, 'the cached Devin client is kept');
  const warned = await (await t.request(`/g/${G}/devin`, { headers: { cookie: session } })).text();
  assert.match(warned, /Devin rejected the saved key on 2026-12-07 13:14:21 UTC/);
  assert.equal((await post(t, `/g/${G}/devin`, session, { ...form, api_key: 'cog_live_secret_9b1c' })).status, 302);
  assert.equal(t.guilds.devin(G)!.keyRejectedAt, null);
});

test('dev login is only enabled with NODE_ENV=development and DEV_LOGIN_GUILD_ID', async () => {
  assert.equal(devLoginEnabled({ NODE_ENV: 'development', DEV_LOGIN_GUILD_ID: G }), true);
  assert.equal(devLoginEnabled({ NODE_ENV: 'production', DEV_LOGIN_GUILD_ID: G }), false);
  assert.equal(devLoginEnabled({ NODE_ENV: 'development' }), false);
  assert.equal(devLoginEnabled({ DEV_LOGIN_GUILD_ID: G }), false);
  const t = setup();
  const prod = createWebApp({
    publicUrl: PUBLIC,
    discordClientId: '1',
    discordClientSecret: 's',
    botPermissions: 1n,
    devinApiUrl: 'https://devin.test',
    secrets: t.secrets,
    guilds: t.guilds,
    sessions: new SessionStore(t.db),
    directory: { hasGuild: () => false, guildName: () => null, member: async () => null, roles: async () => [], channels: async () => [], visibleChannels: async () => [] }
  });
  assert.equal((await prod.request(`${PUBLIC}/auth/dev`)).status, 404);
});

test('the channels page saves the mention settings and rejects bad context counts', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const path = `/g/${G}/channels`;
  const page = await (await t.request(path, { headers: { cookie: session } })).text();
  assert.match(page, /name="context_messages"[^>]*value="10"/);
  assert.match(page, /Only forward messages that @mention Devin/);
  assert.equal((await post(t, path, session, { _csrf: csrf, context_messages: '51' })).status, 400);
  assert.equal((await post(t, path, session, { _csrf: csrf, context_messages: '-1' })).status, 400);
  assert.equal(t.guilds.settings(G)?.contextMessages ?? 10, 10);
  const ok = await post(t, path, session, { _csrf: csrf, context_messages: '0', mention_only: 'on' });
  assert.equal(ok.status, 302);
  assert.equal(t.guilds.settings(G)?.contextMessages, 0);
  assert.equal(t.guilds.settings(G)?.mentionOnlyReplies, true);
  assert.match(t.guilds.auditLog(G)[0].detail, /context messages: 0; only @mentions forwarded: yes/);
});

test('"Run as Devin users" takes only org users, only from Discord Administrators, and audits every change', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  t.responses.set('GET /v3/self', { status: 200, body: { principal_type: 'service_user', org_id: 'org-1' } });
  t.responses.set('GET /v3/organizations/org-1/sessions', { status: 200, body: { items: [] } });
  t.responses.set('GET /v3beta1/organizations/org-1/members/users/user-alice', { status: 200, body: { user_id: 'user-alice' } });
  t.responses.set('GET /v3beta1/organizations/org-1/members/users/user-bob', { status: 200, body: { user_id: 'user-bob' } });
  const form = { _csrf: csrf, api_key: 'cog_live_secret_4f2a', org_id: 'org-1', repos: '', user_map: '', instructions: '' };
  const path = `/g/${G}/devin`;
  assert.equal((await post(t, path, session, form)).status, 302);
  const keep = { ...form, api_key: '' };

  const badFormat = await post(t, path, session, { ...keep, user_map: '100000000000000002 org-admin' });
  assert.equal(badFormat.status, 400);
  assert.match(await badFormat.text(), /Devin user ID \(user-…\)/);
  const notMember = await post(t, path, session, { ...keep, user_map: '100000000000000002 user-mallory' });
  assert.equal(notMember.status, 400);
  assert.match(await notMember.text(), /user-mallory isn(&#39;|')t a user in organization org-1/);
  assert.deepEqual(t.guilds.devin(G)!.userMap, {});

  t.calls.length = 0;
  const map = '100000000000000002 user-alice\n100000000000000003 user-bob';
  assert.equal((await post(t, path, session, { ...keep, user_map: map })).status, 302);
  assert.deepEqual(t.guilds.devin(G)!.userMap, { '100000000000000002': 'user-alice', '100000000000000003': 'user-bob' });
  assert.deepEqual(
    t.calls.map((call) => new URL(call.url).pathname),
    ['/v3beta1/organizations/org-1/members/users/user-alice', '/v3beta1/organizations/org-1/members/users/user-bob']
  );
  assert.equal(t.guilds.auditLog(G)[0].action, 'devin.user_map');
  assert.equal(t.guilds.auditLog(G)[0].detail, 'added 100000000000000002 → user-alice; added 100000000000000003 → user-bob');

  const changed = '100000000000000002 user-bob';
  assert.equal((await post(t, path, session, { ...keep, user_map: changed })).status, 302);
  assert.equal(
    t.guilds.auditLog(G)[0].detail,
    'changed 100000000000000002: user-alice → user-bob; removed 100000000000000003 → user-bob'
  );

  t.state.member = { id: USER, name: 'Dev', roleIds: [G, SETTINGS_ROLE], isAdmin: false, canManageGuild: true };
  const page = await (await t.request(path, { headers: { cookie: session } })).text();
  assert.match(page, /<fieldset disabled>[\s\S]*<textarea name="user_map"/);
  const denied = await post(t, path, session, { ...keep, user_map: '100000000000000002 user-alice' });
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /Only Discord Administrators can change this/);
  assert.deepEqual(t.guilds.devin(G)!.userMap, { '100000000000000002': 'user-bob' });
});

const SETTINGS_ONLY: MemberSnapshot = { id: USER, name: 'Mod', roleIds: [G, SETTINGS_ROLE], isAdmin: false, canManageGuild: false };
const NO_LIMITS = { maxAcu: null, tasksPerDay: null, concurrentTasks: null };

test('a role-granted settings holder can view but not change permissions, the Devin connection or MCP', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  t.responses.set('GET /v3/self', { status: 200, body: { principal_type: 'service_user', org_id: 'org-1' } });
  t.responses.set('GET /v3/organizations/org-1/sessions', { status: 200, body: { items: [] } });
  const devin = { _csrf: csrf, api_key: 'cog_live_secret_4f2a', org_id: 'org-1', repos: '', user_map: '', instructions: '' };
  assert.equal((await post(t, `/g/${G}/devin`, session, devin)).status, 302);
  const rules = [{ roleId: SETTINGS_ROLE, permissions: ['settings' as const], limits: NO_LIMITS }];
  t.guilds.setRoleRules(G, rules);
  const before = t.guilds.auditLog(G).length;

  for (const member of [SETTINGS_ONLY, { ...SETTINGS_ONLY, canManageGuild: true }]) {
    t.state.member = member;
    for (const tab of ['devin', 'permissions', 'mcp']) {
      const page = await t.request(`/g/${G}/${tab}`, { headers: { cookie: session } });
      assert.equal(page.status, 200);
      const text = await page.text();
      assert.match(text, /<fieldset disabled>/);
      assert.match(text, /Only Discord Administrators can change these settings/);
      assert.doesNotMatch(text, /mcp\/remove|devin\/remove/);
    }

    const escalate = await post(t, `/g/${G}/permissions`, session, {
      _csrf: csrf,
      [`p_${SETTINGS_ROLE}`]: 'start_tasks',
      p_administrator: 'reply'
    });
    assert.equal(escalate.status, 403);
    assert.deepEqual(t.guilds.roleRules(G), rules);

    const swap = await post(t, `/g/${G}/devin`, session, { ...devin, api_key: 'cog_attacker_key_9999', org_id: 'org-evil' });
    assert.equal(swap.status, 403);
    assert.equal(t.guilds.devin(G)!.orgId, 'org-1');
    assert.equal(t.guilds.devin(G)!.apiKeyHint, '4f2a');
    assert.equal((await post(t, `/g/${G}/devin/remove`, session, { _csrf: csrf })).status, 403);
    assert.ok(t.guilds.devin(G));

    const token = await post(t, `/g/${G}/mcp/token`, session, { _csrf: csrf });
    assert.equal(token.status, 403);
    assert.doesNotMatch(await token.text(), /d4d_/);
    assert.equal(t.guilds.mcpToken(G), null);
    assert.equal((await post(t, `/g/${G}/mcp/channels`, session, { _csrf: csrf, read: '400000000000000001' })).status, 403);
    assert.deepEqual(t.guilds.mcpReadChannels(G), []);
    assert.equal((await post(t, `/g/${G}/mcp/channels`, session, { _csrf: csrf, read_mode: 'bot', post_mode: 'bot' })).status, 403);
    assert.deepEqual(t.guilds.mcpModes(G), { read: 'custom', post: 'custom' });
    assert.equal((await post(t, `/g/${G}/mcp/tools`, session, { _csrf: csrf })).status, 403);
    assert.deepEqual(t.guilds.mcpDisabledGroups(G), []);
    assert.equal((await post(t, `/g/${G}/mcp/remove`, session, { _csrf: csrf })).status, 403);
  }
  assert.equal(t.guilds.auditLog(G).length, before);
});

test('watched channels and the webhook are set by Administrators, stored encrypted and audited', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const empty = await (await t.request(`/g/${G}/watch`, { headers: { cookie: session } })).text();
  assert.match(empty, /aria-label="About auto-start"/);
  assert.match(empty, /aria-label="About anyone can start"/);
  assert.match(empty, /No webhook yet/);
  assert.match(empty, /href="https:\/\/docs\.devin\.ai\/product-guides\/automations"/);

  const saved = await post(t, `/g/${G}/watch/channels`, session, {
    _csrf: csrf,
    auto_start: '400000000000000003',
    anyone: '400000000000000003',
    webhook: '400000000000000001',
    max_acu: '8',
    tasks_per_day: '2',
    concurrent_tasks: '1'
  });
  assert.equal(saved.status, 302);
  assert.deepEqual(t.guilds.watchChannels(G), [
    { channelId: '400000000000000001', autoStart: false, webhook: true, anyone: false },
    { channelId: '400000000000000003', autoStart: true, webhook: false, anyone: true }
  ]);
  assert.deepEqual(t.guilds.watchLimits(G), { maxAcu: 8, tasksPerDay: 2, concurrentTasks: 1 });
  assert.equal(
    t.guilds.auditLog(G)[0].detail,
    'auto-start: #bug-reports; anyone: #bug-reports; webhook: #general; anyone limits: 8 ACU, 2/day, 1 at once'
  );
  const badLimits = await post(t, `/g/${G}/watch/channels`, session, {
    _csrf: csrf,
    max_acu: '0',
    tasks_per_day: '2',
    concurrent_tasks: '1'
  });
  assert.equal(badLimits.status, 400, 'limits must be at least 1');
  assert.equal(t.guilds.watchChannels(G).length, 2);

  for (const url of ['http://hooks.example.com/x', 'https://127.0.0.1/x', 'https://localhost/x', '']) {
    const bad = await post(t, `/g/${G}/watch/webhook`, session, { _csrf: csrf, url, secret: 'x' });
    assert.equal(bad.status, 400, url);
  }
  assert.equal(t.guilds.webhook(G), null);
  const hook = 'https://hooks.example.com/api/devin/inbox-123?token=abc';
  const ok = await post(t, `/g/${G}/watch/webhook`, session, { _csrf: csrf, url: hook, secret: 'whsec_1', include_threads: 'on' });
  assert.equal(ok.status, 302);
  const stored = t.guilds.webhook(G)!;
  assert.equal(t.secrets.decrypt(stored.urlEncrypted, G), hook);
  assert.equal(t.secrets.decrypt(stored.secretEncrypted!, G), 'whsec_1');
  assert.deepEqual([stored.urlHint, stored.includeThreads, stored.includeBots], ['hooks.example.com', true, false]);
  assert.doesNotMatch(JSON.stringify(t.db.prepare('select * from guild_webhook').all()), /inbox-123|whsec_1/);
  assert.doesNotMatch(JSON.stringify(t.guilds.auditLog(G)), /inbox-123|whsec_1|token=abc/);
  const page = await (await t.request(`/g/${G}/watch`, { headers: { cookie: session } })).text();
  assert.match(page, /set, host hooks\.example\.com/);
  assert.doesNotMatch(page, /inbox-123|whsec_1/);

  await post(t, `/g/${G}/watch/webhook`, session, { _csrf: csrf, url: '', secret: '', include_bots: 'on' });
  const kept = t.guilds.webhook(G)!;
  assert.equal(t.secrets.decrypt(kept.urlEncrypted, G), hook, 'an empty URL keeps the current one');
  assert.equal(t.secrets.decrypt(kept.secretEncrypted!, G), 'whsec_1', 'an empty secret keeps the current one');
  assert.deepEqual([kept.includeThreads, kept.includeBots], [false, true]);

  t.state.member = SETTINGS_ONLY;
  t.guilds.setRoleRules(G, [{ roleId: SETTINGS_ROLE, permissions: ['settings'], limits: NO_LIMITS }]);
  const view = await (await t.request(`/g/${G}/watch`, { headers: { cookie: session } })).text();
  assert.match(view, /<fieldset disabled>/);
  assert.doesNotMatch(view, /watch\/webhook\/remove/);
  const before = t.guilds.auditLog(G).length;
  assert.equal((await post(t, `/g/${G}/watch/channels`, session, { _csrf: csrf, max_acu: '5', tasks_per_day: '3', concurrent_tasks: '1' })).status, 403);
  assert.equal((await post(t, `/g/${G}/watch/webhook`, session, { _csrf: csrf, url: 'https://evil.example.com/' })).status, 403);
  assert.equal((await post(t, `/g/${G}/watch/webhook/remove`, session, { _csrf: csrf })).status, 403);
  assert.equal(t.guilds.watchChannels(G).length, 2);
  assert.equal(t.guilds.webhook(G)!.urlHint, 'hooks.example.com');
  assert.equal(t.guilds.auditLog(G).length, before);

  t.state.member = { id: USER, name: 'Dev', roleIds: [G], isAdmin: true, canManageGuild: true };
  assert.equal((await post(t, `/g/${G}/watch/webhook/remove`, session, { _csrf: csrf })).status, 302);
  assert.equal(t.guilds.webhook(G), null);
  assert.equal(t.guilds.auditLog(G)[0].action, 'webhook.remove');
});

test('members who are not Administrators only change Channels tab entries they can view', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const MODS = '400000000000000002';
  t.directory.channels = async () => [
    { id: '400000000000000001', name: 'general', kind: 'text', category: null, position: 0 },
    { id: MODS, name: 'mods', kind: 'text', category: null, position: 1, public: false },
    { id: '400000000000000003', name: 'bug-reports', kind: 'forum', category: 'Community', position: 2 }
  ];
  t.guilds.setRoleRules(G, [{ roleId: SETTINGS_ROLE, permissions: ['settings'], limits: NO_LIMITS }]);
  t.state.member = SETTINGS_ONLY;
  const path = `/g/${G}/channels`;

  const page = await (await t.request(path, { headers: { cookie: session } })).text();
  assert.match(page, new RegExp(`name="allowed" value="${MODS}"[^>]* disabled`));
  assert.match(page, new RegExp(`name="task_channel" value="${MODS}"[^>]* disabled`));
  assert.doesNotMatch(page, /name="allowed" value="400000000000000001"[^>]* disabled/);
  assert.match(page, /hidden from you/);

  const grab = new URLSearchParams([
    ['_csrf', csrf],
    ['allowed', '400000000000000001'],
    ['allowed', MODS],
    ['task_channel', MODS]
  ]);
  const saved = await t.request(path, {
    method: 'POST',
    headers: { cookie: session, origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    body: grab
  });
  assert.equal(saved.status, 302);
  assert.deepEqual(t.guilds.allowedChannels(G), ['400000000000000001']);
  assert.equal(t.guilds.settings(G)?.taskChannelId ?? null, null);
  assert.match(t.guilds.auditLog(G)[0].detail, /ignored channels the editor can't view: #mods$/);

  t.guilds.setChannels(G, [MODS], MODS);
  assert.equal((await post(t, path, session, { _csrf: csrf, allowed: '400000000000000001' })).status, 302);
  assert.deepEqual(t.guilds.allowedChannels(G).sort(), ['400000000000000001', MODS]);
  assert.equal(t.guilds.settings(G)?.taskChannelId, MODS);
  assert.equal((await post(t, path, session, { _csrf: csrf, task_channel: '' })).status, 302);
  assert.deepEqual(t.guilds.allowedChannels(G), [MODS]);
  assert.equal(t.guilds.settings(G)?.taskChannelId ?? null, null);

  t.state.member = { id: USER, name: 'Dev', roleIds: [G], isAdmin: true, canManageGuild: true };
  assert.equal((await post(t, path, session, { _csrf: csrf, allowed: '400000000000000001', task_channel: MODS })).status, 302);
  assert.deepEqual(t.guilds.allowedChannels(G), ['400000000000000001']);
  assert.equal(t.guilds.settings(G)?.taskChannelId, MODS);
});

test('the landing page, docs and images are public', async () => {
  const t = setup();
  const home = await t.request('/');
  assert.equal(home.status, 200);
  const page = await home.text();
  assert.match(page, /href="\/auth\/invite"/);
  assert.match(page, /href="\/auth\/login"/);
  assert.match(page, new RegExp(`og:image" content="${PUBLIC}/assets/avatar.png"`));
  const docs = await t.request('/docs');
  assert.equal(docs.status, 200);
  assert.match(await docs.text(), /id="getting-started"/);
  for (const name of ['logo.png', 'favicon.png', 'apple-touch-icon.png', 'avatar.png']) {
    const image = await t.request(`/assets/${name}`);
    assert.equal(image.status, 200, name);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.deepEqual([...new Uint8Array(await image.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }
  const logo = await t.request('/assets/logo.svg');
  assert.equal(logo.status, 200);
  assert.equal(logo.headers.get('content-type'), 'image/svg+xml');
  assert.match(await logo.text(), /^<svg /);
  assert.equal((await t.request('/assets/missing.png')).status, 404);
});

test('public pages are indexable, with canonical URLs, structured data, robots.txt and a sitemap', async () => {
  const t = setup();
  const home = await (await t.request('/')).text();
  assert.match(home, new RegExp(`<link rel="canonical" href="${PUBLIC}/">`));
  assert.match(home, /<meta name="twitter:card" content="summary">/);
  assert.doesNotMatch(home, /name="robots"/);
  const data = [...home.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  assert.deepEqual(data.map((d) => d['@type']), ['WebSite', 'SoftwareApplication']);
  assert.equal(data[1].url, `${PUBLIC}/`);
  assert.match(await (await t.request('/docs')).text(), new RegExp(`<link rel="canonical" href="${PUBLIC}/docs">`));

  const robots = await t.request('/robots.txt');
  assert.equal(robots.status, 200);
  const rules = await robots.text();
  assert.match(rules, /^Disallow: \/g\/$/m);
  assert.match(rules, new RegExp(`^Sitemap: ${PUBLIC}/sitemap.xml$`, 'm'));
  const sitemap = await t.request('/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type') ?? '', /application\/xml/);
  const locs = [...(await sitemap.text()).matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, [`${PUBLIC}/`, `${PUBLIC}/docs`]);

  const missing = await (await t.request('/auth/callback')).text();
  assert.match(missing, /<meta name="robots" content="noindex">/);
  assert.doesNotMatch(missing, /rel="canonical"/);
});

test('channel lists filter by name or category and a filtered save only changes the channels shown', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  t.guilds.setChannels(G, ['400000000000000003'], null);
  t.guilds.setMcpChannels(G, ['400000000000000003'], ['400000000000000003']);

  for (const path of [`/g/${G}/channels`, `/g/${G}/mcp`]) {
    const all = await (await t.request(path, { headers: { cookie: session } })).text();
    assert.match(all, /<form id="channel-search" method="get" action="[^"]+"/);
    assert.match(all, /name="q" form="channel-search"/);
    assert.match(all, /class="only-ticked"/);
    assert.match(all, /<span class="cat">Community<\/span><span class="count">1 ticked<\/span>/);
    assert.doesNotMatch(all, /name="scoped"/);
    const found = await (await t.request(`${path}?q=%23BUG`, { headers: { cookie: session } })).text();
    assert.match(found, /value="400000000000000003"/);
    assert.doesNotMatch(found, /value="400000000000000001"/);
    assert.match(found, /1 of 2 channels match/);
    assert.match(found, /name="scoped" value="1"><input type="hidden" name="shown" value="400000000000000003">/);
    const byCategory = await (await t.request(`${path}?q=community`, { headers: { cookie: session } })).text();
    assert.match(byCategory, /value="400000000000000003"/);
    const none = await (await t.request(`${path}?q=nothing`, { headers: { cookie: session } })).text();
    assert.match(none, /No channels match &quot;nothing&quot;|No channels match "nothing"/);
  }

  const channels = await post(t, `/g/${G}/channels`, session, {
    _csrf: csrf, q: 'general', scoped: '1', shown: '400000000000000001', allowed: '400000000000000001'
  });
  assert.equal(channels.status, 302);
  assert.equal(channels.headers.get('location'), `/g/${G}/channels?saved=1&q=general`);
  assert.deepEqual(t.guilds.allowedChannels(G).sort(), ['400000000000000001', '400000000000000003']);
  assert.equal(t.guilds.settings(G)?.taskChannelId ?? null, null);

  const mcp = new URLSearchParams([
    ['_csrf', csrf], ['q', 'bug'], ['scoped', '1'], ['shown', '400000000000000003'],
    ['post', '400000000000000001']
  ]);
  const saved = await t.request(`/g/${G}/mcp/channels`, {
    method: 'POST',
    headers: { cookie: session, origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    body: mcp
  });
  assert.equal(saved.status, 302);
  assert.equal(saved.headers.get('location'), `/g/${G}/mcp?saved=1&q=bug`);
  assert.deepEqual(t.guilds.mcpReadChannels(G), []);
  assert.deepEqual(t.guilds.mcpPostChannels(G), []);
});

test('the GitHub token is checked, stored encrypted, never shown and removable', async () => {
  const t = setup();
  const { session, csrf } = await signIn(t);
  const token = 'github_pat_0123456789abcdefWXYZ';
  t.responses.set('GET /user', { status: 401, body: { message: 'Bad credentials' } });
  const rejected = await post(t, `/g/${G}/github`, session, { _csrf: csrf, github_token: token });
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /GitHub rejected this token/);
  assert.equal(t.guilds.github(G), null);

  t.responses.set('GET /user', { status: 200, body: { login: 'merge-bot' } });
  assert.equal((await post(t, `/g/${G}/github`, session, { _csrf: csrf, github_token: token })).status, 302);
  const saved = t.guilds.github(G)!;
  assert.equal(saved.login, 'merge-bot');
  assert.equal(saved.tokenHint, 'WXYZ');
  assert.doesNotMatch(saved.tokenEncrypted, /github_pat/);
  assert.equal(t.secrets.decrypt(saved.tokenEncrypted, G), token);
  const page = await (await t.request(`/g/${G}/devin`, { headers: { cookie: session } })).text();
  assert.match(page, /merge-bot/);
  assert.doesNotMatch(page, /github_pat_0123/);
  assert.equal(t.guilds.auditLog(G)[0].action, 'github.update');

  assert.equal((await post(t, `/g/${G}/github/remove`, session, { _csrf: csrf })).status, 302);
  assert.equal(t.guilds.github(G), null);
});
