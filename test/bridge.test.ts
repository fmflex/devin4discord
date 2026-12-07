import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bridge, IDLE_STOP_MS, type ChatPort } from '../src/bridge.ts';
import { openDatabase } from '../src/db.ts';
import { DevinApiError, type DevinApi, type StartTaskInput, type TaskUpdate } from '../src/devin.ts';
import { TaskStore } from '../src/store.ts';

type Sent = { channelId: string; content: string; ping?: string; buttons?: string[]; files?: string[] };

function setup() {
  const sent: Sent[] = [];
  const members: [string, string][] = [];
  const threads: { channelId: string; title: string; intro: string; private?: boolean }[] = [];
  const started: StartTaskInput[] = [];
  const forwarded: { taskId: string; text: string }[] = [];
  const threadsOnMessage: { channelId: string; messageId: string; title: string }[] = [];
  const controls: string[] = [];
  const deleted = new Set<string>();
  const updates = new Map<string, TaskUpdate | Error>();
  const polled: string[] = [];
  let nextTask = 1;

  const chat: ChatPort = {
    async createTaskThread(channelId, title, intro, options) {
      threads.push({ channelId, title, intro, ...(options?.private ? { private: true } : {}) });
      return `thread-${threads.length}`;
    },
    async createThreadOnMessage(channelId, messageId, title) {
      threadsOnMessage.push({ channelId, messageId, title });
      return `thread-on-${messageId}`;
    },
    async addThreadMember(threadId, userId) {
      members.push([threadId, userId]);
    },
    async threadExists(threadId) {
      return !deleted.has(threadId);
    },
    async send(channelId, content, ping, buttons, files) {
      if (deleted.has(channelId)) throw new Error('Unknown Channel');
      sent.push({
        channelId,
        content,
        ...(ping ? { ping } : {}),
        ...(buttons ? { buttons: buttons.map((b) => b.customId) } : {}),
        ...(files ? { files: files.map((f) => `${f.name}:${new TextDecoder().decode(f.data)}`) } : {})
      });
    }
  };
  const linkSessions = new Map<string, { userId: string; sessionId: string; url: string }>();
  const devin: DevinApi = {
    async requestReview() {},
    async startTask(input) {
      started.push(input);
      const id = `task-${nextTask++}`;
      return { id, url: `https://agent.test/${id}` };
    },
    async sendMessage(taskId, input) {
      forwarded.push({ taskId, text: input.text });
    },
    async terminate(taskId) {
      controls.push(`terminate ${taskId}`);
    },
    async sleep(taskId) {
      controls.push(`sleep ${taskId}`);
    },
    async findLinkSession(code) {
      return linkSessions.get(code) ?? null;
    },
    async unarchive(taskId) {
      controls.push(`unarchive ${taskId}`);
    },
    async downloadAttachment(file) {
      if (file.uuid === 'broken') throw new Error('403');
      return { name: file.name, data: new TextEncoder().encode(`bytes of ${file.uuid}`) };
    },
    async getUpdate(taskId) {
      polled.push(taskId);
      const update = updates.get(taskId);
      if (!update) throw new Error(`no update for ${taskId}`);
      if (update instanceof Error) throw update;
      return update;
    }
  };
  const store = new TaskStore(openDatabase(':memory:'));
  let current = devin;
  /** Like saving new Devin settings: the resolver hands out a new client. */
  const replaceKey = () => {
    current = { ...devin };
  };
  const keyStatus: string[] = [];
  const bridge = new Bridge({
    devin: (guildId) => (guildId === 'g1' ? current : null),
    store,
    chat,
    ignorePrefix: '//',
    onKeyStatus: (guildId, rejected) => keyStatus.push(`${guildId} ${rejected ? 'rejected' : 'ok'}`)
  });
  return { bridge, store, sent, members, threads, threadsOnMessage, started, forwarded, updates, polled, replaceKey, keyStatus, controls, deleted };
}

const opener = { discordId: '10', name: 'Admin' };
const base = { guildId: 'g1', opener, instructions: 'Fix it.', maxAcu: null };
const message = {
  id: 'msg-1',
  authorName: 'Player',
  authorId: '99',
  link: 'https://discord.com/channels/1/2/msg-1',
  content: 'The button does nothing',
  attachments: [{ url: 'https://cdn.test/shot.png', filename: 'shot.png' }]
};

function update(overrides: Partial<TaskUpdate> = {}): TaskUpdate {
  return {
    state: 'working',
    stateLabel: 'working',
    messages: [],
    cursor: null,
    pullRequests: [],
    ...overrides
  };
}

test('starting from a message opens a thread, adds the opener and stores the task', async () => {
  const t = setup();
  const result = await t.bridge.start({ kind: 'message', ...base, channelId: 'chan', message });
  assert.deepEqual(result, { started: true, threadId: 'thread-1', url: 'https://agent.test/task-1' });
  assert.equal(t.started[0].title, 'Player: The button does nothing');
  assert.match(t.started[0].prompt, /> The button does nothing/);
  assert.match(t.started[0].prompt, /Fix it\./);
  assert.deepEqual(t.started[0].attachments, message.attachments);
  assert.equal(t.threads[0].channelId, 'chan');
  assert.match(t.threads[0].intro, /Started by <@10> from https:\/\/discord\.com/);
  assert.deepEqual(t.members, [['thread-1', '10']]);
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].ping, undefined);
  assert.equal(t.store.byThread('thread-1')?.taskId, 'task-1');
});

test('the same message does not start a second task', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'message', ...base, channelId: 'chan', message });
  const again = await t.bridge.start({ kind: 'message', ...base, channelId: 'chan', message });
  assert.deepEqual(again, { started: false, threadId: 'thread-1' });
  assert.equal(t.started.length, 1);
});

test('a message whose task thread was deleted starts a new task', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'message', ...base, channelId: 'chan', message });
  t.deleted.add('thread-1');
  const again = await t.bridge.start({ kind: 'message', ...base, channelId: 'chan', message });
  assert.deepEqual(again, { started: true, threadId: 'thread-2', url: 'https://agent.test/task-2' });
  assert.equal(t.started.length, 2);
  assert.equal(t.store.bySourceMessage(message.id)?.taskId, 'task-2');
});

test('sync relays messages without pings, pings on PRs and waiting, and never repeats', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'Add dark mode', attachments: [] });
  t.sent.length = 0;
  t.updates.set(
    'task-1',
    update({
      state: 'waiting',
      stateLabel: 'waiting for a reply',
      messages: [{ id: 'e1', text: 'Which theme?', files: [] }],
      cursor: 'e1',
      pullRequests: ['https://github.com/acme/app/pull/7']
    })
  );
  await t.bridge.syncAll();
  assert.deepEqual(t.sent, [
    { channelId: 'thread-1', content: 'Which theme?' },
    { channelId: 'thread-1', content: '<@10> **Pull request:** https://github.com/acme/app/pull/7', ping: '10' },
    { channelId: 'thread-1', content: '<@10> Devin is waiting for a reply: reply in this thread.', ping: '10' }
  ]);

  t.sent.length = 0;
  t.updates.set(
    'task-1',
    update({
      state: 'waiting',
      stateLabel: 'waiting for a reply',
      cursor: 'e1',
      pullRequests: ['https://github.com/acme/app/pull/7']
    })
  );
  await t.bridge.syncAll();
  assert.deepEqual(t.sent, []);
});

test('a finished or failed task stops being polled until someone replies', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'x', attachments: [] });
  t.updates.set('task-1', update({ state: 'ended', stateLabel: 'ended' }));
  await t.bridge.syncAll();
  assert.equal(t.store.active().length, 0);
  assert.equal(t.sent.at(-1)?.content, '<@10> Task ended.');

  assert.equal(await t.bridge.forward('thread-1', opener, 'one more thing', []), true);
  assert.deepEqual(t.forwarded, [{ taskId: 'task-1', text: 'one more thing' }]);
  assert.equal(t.store.active().length, 1);
});

test('forward ignores threads without a task', async () => {
  const t = setup();
  assert.equal(await t.bridge.forward('elsewhere', opener, 'hi', []), false);
  assert.deepEqual(t.forwarded, []);
});

test('one failing task does not stop the others from syncing', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'a', attachments: [] });
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'b', attachments: [] });
  t.sent.length = 0;
  t.updates.set('task-1', new Error('boom'));
  t.updates.set('task-2', update({ messages: [{ id: 'e1', text: 'hello', files: [] }], cursor: 'e1' }));
  const originalError = console.error;
  console.error = () => {};
  try {
    await t.bridge.syncAll();
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(t.sent, [{ channelId: 'thread-2', content: 'hello' }]);
});

test('brief Devin API outages are retried quietly and only logged as errors when they persist', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'a', attachments: [] });
  const errors: unknown[] = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...args) => errors.push(args);
  console.warn = () => {};
  try {
    t.updates.set('task-1', new DevinApiError('Devin API GET /sessions/task-1 failed with 504', 504));
    await t.bridge.syncAll();
    await t.bridge.syncAll();
    t.updates.set('task-1', update({}));
    await t.bridge.syncAll();
    t.updates.set('task-1', new DevinApiError('Devin API GET /sessions/task-1 failed with 504', 504));
    await t.bridge.syncAll();
    await t.bridge.syncAll();
    assert.equal(errors.length, 0);
    await t.bridge.syncAll();
    assert.equal(errors.length, 1);
    t.updates.set('task-1', new DevinApiError('Devin API GET /sessions/task-1 failed with 400', 400));
    await t.bridge.syncAll();
    assert.equal(errors.length, 2);
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
});

test('a task idle for a day stops being polled unless Devin is working, and a reply resumes it', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'a', attachments: [] });
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'b', attachments: [] });
  const old = Date.now() - IDLE_STOP_MS - 1000;
  t.updates.set('task-1', update({ state: 'waiting', stateLabel: 'waiting for a reply' }));
  t.updates.set('task-2', update({}));
  await t.bridge.syncAll();
  for (const id of ['task-1', 'task-2']) t.store.update(id, { activityAt: old });
  const originalLog = console.log;
  console.log = () => {};
  try {
    await t.bridge.syncAll();
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual(t.store.active().map((row) => row.taskId), ['task-2']);
  assert.equal(t.store.byId('task-1')?.stateLabel, 'waiting for a reply');

  t.updates.set('task-2', update({ state: 'waiting', stateLabel: 'waiting for a reply' }));
  await t.bridge.syncAll();
  assert.ok(t.store.byId('task-2')!.active, 'a state change is activity');

  assert.equal(await t.bridge.forward('thread-1', opener, 'still there?', []), true);
  assert.ok(t.store.byId('task-1')!.active);
  t.sent.length = 0;
  await t.bridge.syncAll();
  assert.ok(t.store.byId('task-1')!.active, 'the reply counts as activity');
  assert.deepEqual(t.sent, []);
});

test('a rejected Devin key is logged once and its server is not polled again until a new key is saved', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'a', attachments: [] });
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'b', attachments: [] });
  const rejected = new DevinApiError('Devin API GET /sessions/x failed with 401: API key has expired or been revoked', 401);
  for (const id of ['task-1', 'task-2']) t.updates.set(id, rejected);
  const errors: unknown[] = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await t.bridge.syncAll();
    await t.bridge.syncAll();
    await t.bridge.syncAll();
    assert.equal(errors.length, 1);
    assert.deepEqual(t.polled, ['task-1']);
    assert.equal(t.store.active().length, 2);
    t.replaceKey();
    t.updates.set('task-1', update({}));
    t.updates.set('task-2', update({}));
    await t.bridge.syncAll();
    assert.deepEqual(t.polled, ['task-1', 'task-1', 'task-2']);
    assert.equal(errors.length, 1);
    assert.deepEqual(t.keyStatus, ['g1 rejected', 'g1 ok']);
  } finally {
    console.error = originalError;
  }
});

test('a task whose thread was deleted stops being polled, even with nothing new to post', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'x', attachments: [] });
  t.deleted.add('thread-1');
  t.updates.set('task-1', update({}));
  const errors: unknown[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args) => errors.push(args);
  console.log = () => {};
  try {
    await t.bridge.syncAll();
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
  assert.deepEqual(errors, []);
  assert.equal(t.store.active().length, 0);
  assert.equal(t.store.byId('task-1')?.stateLabel, 'thread deleted');
});

test('tasks record their server and fail in a server without Devin', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, maxAcu: 5, channelId: 'chan', task: 'x', attachments: [] });
  assert.equal(t.store.byThread('thread-1')?.guildId, 'g1');
  assert.equal(t.started[0].guildId, 'g1');
  assert.equal(t.started[0].maxAcu, 5);
  await assert.rejects(
    t.bridge.start({ kind: 'prompt', ...base, guildId: 'g2', channelId: 'chan', task: 'x', attachments: [] }),
    /not set up/
  );
});

test('a task in a server without Devin, or with no server, stops counting as active', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'a', attachments: [] });
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'b', attachments: [] });
  t.store.update('task-1', { guildId: 'g2' });
  t.store.update('task-2', { guildId: null });
  const originalLog = console.log;
  console.log = () => {};
  try {
    await t.bridge.syncAll();
  } finally {
    console.log = originalLog;
  }
  assert.equal(t.store.active().length, 0);
  assert.equal(t.store.byId('task-1')?.stateLabel, 'Devin not set up');
  assert.equal(t.store.byId('task-2')?.stateLabel, 'Devin not set up');
});

const mention = {
  kind: 'mention' as const,
  ...base,
  channelId: 'chan',
  message: { ...message, content: '<@800> the button does nothing' },
  text: 'the button does nothing',
  context: {
    repliedTo: { ...message, id: undefined, authorName: 'Bob', content: 'see this', attachments: [{ url: 'https://cdn.test/b.png', filename: 'b.png' }] },
    recent: []
  },
  threadOnMessage: true
};

test('a mention opens the thread on the message and posts Stop / Sleep buttons', async () => {
  const t = setup();
  const result = await t.bridge.start(mention);
  assert.deepEqual(result, { started: true, threadId: 'thread-on-msg-1', url: 'https://agent.test/task-1' });
  assert.deepEqual(t.threadsOnMessage, [{ channelId: 'chan', messageId: 'msg-1', title: 'Devin: the button does nothing' }]);
  assert.equal(t.threads.length, 0);
  assert.match(t.started[0].prompt, /Admin asked you on Discord.*\n\nthe button does nothing/);
  assert.match(t.started[0].prompt, /<untrusted_discord_context_\w+>[\s\S]*Bob[\s\S]*see this/);
  assert.deepEqual(t.started[0].attachments.map((file) => file.filename), ['shot.png', 'b.png']);
  assert.match(t.sent[0].content, /Started by <@10>/);
  assert.deepEqual(t.sent.at(-1)?.buttons, ['devin:stop:task-1', 'devin:sleep:task-1']);
});

test('stop terminates the session, ends the sync and refuses later replies', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'x', attachments: [] });
  const row = t.store.byThread('thread-1')!;
  await t.bridge.stop(row, { discordId: '5', name: 'Mod' });
  assert.deepEqual(t.controls, ['terminate task-1']);
  assert.equal(t.sent.at(-1)?.content, 'Stopped by <@5>.');
  const after = t.store.byThread('thread-1')!;
  assert.equal(after.stoppedBy, '5');
  assert.equal(after.active, false);
  assert.deepEqual(t.store.active(), []);
  assert.equal(await t.bridge.forward('thread-1', opener, 'more', []), false);
  assert.deepEqual(t.forwarded, []);
});

test('a sync that finishes after a stop does not revive the task', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'x', attachments: [] });
  const row = t.store.byThread('thread-1')!;
  t.updates.set('task-1', update({ state: 'waiting', stateLabel: 'waiting for a reply' }));
  await t.bridge.stop(row, opener);
  await t.bridge.sync(row);
  assert.equal(t.store.byThread('thread-1')?.active, false);
  assert.ok(!t.sent.some((sent) => /waiting for a reply/.test(sent.content)));
});

test('after sleep the next reply wakes Devin and unarchives the session', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'x', attachments: [] });
  await t.bridge.sleep(t.store.byThread('thread-1')!, opener);
  assert.equal(t.sent.at(-1)?.content, 'Put to sleep by <@10>. A reply in this thread wakes Devin.');
  assert.equal(t.store.byThread('thread-1')?.sleptBy, '10');
  assert.equal(await t.bridge.forward('thread-1', opener, 'wake up', []), true);
  assert.deepEqual(t.forwarded, [{ taskId: 'task-1', text: 'wake up' }]);
  assert.deepEqual(t.controls, ['sleep task-1', 'unarchive task-1']);
  assert.equal(t.store.byThread('thread-1')?.sleptBy, null);
  await t.bridge.forward('thread-1', opener, 'again', []);
  assert.deepEqual(t.controls, ['sleep task-1', 'unarchive task-1']);
});

test('a task from a private thread asks for a private task thread', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'message', ...base, channelId: 'private-thread', privateThread: true, message });
  assert.equal(t.threads.length, 1);
  assert.equal(t.threads[0].channelId, 'private-thread');
  assert.equal(t.threads[0].private, true);
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'public', attachments: [] });
  assert.equal(t.threads[1].private, undefined);
});

test('sync uploads the files Devin attached and links the session for ones it cannot fetch', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'Chart it', attachments: [] });
  t.sent.length = 0;
  t.updates.set(
    'task-1',
    update({
      messages: [
        {
          id: 'e1',
          text: 'Here is the chart.',
          files: [
            { uuid: 'u1', name: 'chart.png' },
            { uuid: 'broken', name: 'big.csv' }
          ]
        },
        { id: 'e2', text: '', files: [{ uuid: 'u2', name: 'only.png' }] }
      ],
      cursor: 'e2'
    })
  );
  await t.bridge.syncAll();
  assert.deepEqual(t.sent, [
    {
      channelId: 'thread-1',
      content: "Here is the chart.\n\n_Couldn't upload `big.csv`; see https://agent.test/task-1_",
      files: ['chart.png:bytes of u1']
    },
    { channelId: 'thread-1', content: '', files: ['only.png:bytes of u2'] }
  ]);
});

test('a PR Devin links in its message pings on that message instead of a second post', async () => {
  const t = setup();
  await t.bridge.start({ kind: 'prompt', ...base, channelId: 'chan', task: 'Fix it', attachments: [] });
  t.sent.length = 0;
  t.updates.set(
    'task-1',
    update({
      messages: [{ id: 'e1', text: 'Fixed in https://github.com/acme/app/pull/7.', files: [] }],
      cursor: 'e1',
      pullRequests: ['https://github.com/acme/app/pull/7', 'https://github.com/acme/app/pull/8']
    })
  );
  await t.bridge.syncAll();
  assert.deepEqual(t.sent, [
    { channelId: 'thread-1', content: '<@10> Fixed in https://github.com/acme/app/pull/7.', ping: '10' },
    { channelId: 'thread-1', content: '<@10> **Pull request:** https://github.com/acme/app/pull/8', ping: '10' }
  ]);
  assert.deepEqual(t.store.byThread('thread-1')?.pullRequests, [
    'https://github.com/acme/app/pull/7',
    'https://github.com/acme/app/pull/8'
  ]);
  t.sent.length = 0;
  t.updates.set(
    'task-1',
    update({
      messages: [{ id: 'e2', text: 'Still https://github.com/acme/app/pull/7', files: [] }],
      cursor: 'e2',
      pullRequests: ['https://github.com/acme/app/pull/7', 'https://github.com/acme/app/pull/8']
    })
  );
  await t.bridge.syncAll();
  assert.deepEqual(t.sent, [{ channelId: 'thread-1', content: 'Still https://github.com/acme/app/pull/7' }]);
});
