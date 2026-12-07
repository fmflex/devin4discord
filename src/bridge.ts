import { randomToken, sha256 } from './crypto.ts';
import { DevinApiError, type AgentMessage, type Attachment, type DevinApi, type DownloadedFile, type Person } from './devin.ts';
import {
  MCP_TASK_KEY_PREFIX,
  chunkMessage,
  mcpTaskKeyNote,
  forwardedMessagePrompt,
  isFinalState,
  mentionPrompt,
  shortTitle,
  stateAnnouncement,
  taskPrompt,
  type ForwardedMessage,
  type MentionContext
} from './format.ts';
import type { TaskRow, TaskStore } from './store.ts';

import { controlId } from './triggers.ts';

/** Polls in a row a task may hit 429/5xx from Devin before it's logged as an error. */
const TRANSIENT_FAILURES_BEFORE_ERROR = 3;

/** A task that isn't working and has had no activity this long stops being polled until the next reply. */
export const IDLE_STOP_MS = 24 * 60 * 60 * 1000;

function isTransient(error: unknown) {
  return error instanceof DevinApiError && (error.status === 429 || error.status >= 500);
}

function isKeyRejected(error: unknown) {
  return error instanceof DevinApiError && error.status === 401;
}

export type ChatButton = { customId: string; label: string; style: 'danger' | 'secondary' };

/** The Discord operations the bridge needs; implemented with discord.js. */
export interface ChatPort {
  /**
   * Posts `intro` in the channel and opens a thread on it. With `private`, or when `channelId` is a
   * private thread, it opens a private thread in the parent instead and posts `intro` inside it.
   */
  createTaskThread(channelId: string, title: string, intro: string, options?: { private?: boolean }): Promise<string>;
  /** Opens a thread on an existing message, e.g. the one that @mentioned the bot. */
  createThreadOnMessage(channelId: string, messageId: string, title: string): Promise<string>;
  addThreadMember(threadId: string, userId: string): Promise<void>;
  /** False only when Discord says the thread no longer exists (e.g. it was deleted). */
  threadExists(threadId: string): Promise<boolean>;
  /** Posts one message, with `files` uploaded on it; mentions are only allowed for `pingUserId`. */
  send(
    channelId: string,
    content: string,
    pingUserId?: string,
    buttons?: ChatButton[],
    files?: DownloadedFile[]
  ): Promise<void>;
}

export type StartRequest = {
  guildId: string;
  opener: Person;
  /** Channel the thread is opened in. */
  channelId: string;
  instructions: string;
  maxAcu: number | null;
  /** The request came from a private thread, so the task thread must be private too. */
  privateThread?: boolean;
  /** The server has an MCP token, so the session gets its own task key for the task-thread tools. */
  mcpTools?: boolean;
} & (
  | { kind: 'message'; message: ForwardedMessage & { id: string } }
  | { kind: 'prompt'; task: string; attachments: Attachment[] }
  | {
      kind: 'mention';
      /** The requester's message; `text` is its content without the mention. */
      message: ForwardedMessage & { id: string };
      text: string;
      context: MentionContext;
      /** Open the thread on the message itself rather than posting a new one. */
      threadOnMessage: boolean;
      /** `channelId` is the thread the message started (a forum post): use it as the task thread. */
      inThread?: boolean;
    }
);

export function controlButtons(taskId: string): ChatButton[] {
  return [
    { customId: controlId('stop', taskId), label: 'Stop', style: 'danger' },
    { customId: controlId('sleep', taskId), label: 'Sleep', style: 'secondary' }
  ];
}

export type StartResult =
  | { started: true; threadId: string; url: string }
  | { started: false; threadId: string };

const SLEEP_LABEL = 'asleep (a reply wakes it)';

/** Returns the server's Devin client, or null when the server isn't set up. */
export type DevinResolver = (guildId: string) => DevinApi | null;

export class Bridge {
  private readonly devin: DevinResolver;
  private readonly store: TaskStore;
  private readonly chat: ChatPort;
  private readonly ignorePrefix: string;
  private readonly syncing = new Set<string>();
  /** Consecutive transient sync failures per task, so a brief Devin API outage isn't logged as an error. */
  private readonly transientFailures = new Map<string, number>();
  /**
   * Each server's Devin client whose key was rejected (401). Its tasks aren't polled until the resolver
   * returns a different client, i.e. a new key or settings were saved.
   */
  private readonly rejectedKeys = new Map<string, DevinApi>();
  /** Servers whose key worked since start-up or since it was last rejected. */
  private readonly acceptedKeys = new Set<string>();
  private readonly onKeyStatus: (guildId: string, rejected: boolean) => void;

  constructor(options: {
    devin: DevinResolver;
    store: TaskStore;
    chat: ChatPort;
    ignorePrefix: string;
    /** Told when a server's key is rejected, and when it works again, so the setup UI can say so. */
    onKeyStatus?: (guildId: string, rejected: boolean) => void;
  }) {
    this.devin = options.devin;
    this.store = options.store;
    this.chat = options.chat;
    this.ignorePrefix = options.ignorePrefix;
    this.onKeyStatus = options.onKeyStatus ?? (() => {});
  }

  async start(request: StartRequest): Promise<StartResult> {
    if (request.kind !== 'prompt') {
      const existing = await this.taskForMessage(request.message.id);
      if (existing) return { started: false, threadId: existing.threadId };
    }
    const devin = this.devin(request.guildId);
    if (!devin) throw new Error('Devin is not set up in this server.');
    const forwarded = request.kind === 'prompt' ? null : request.message;
    const mcpKey = request.mcpTools ? `${MCP_TASK_KEY_PREFIX}${randomToken(32)}` : null;
    const instructions = mcpKey ? `${request.instructions}\n\n${mcpTaskKeyNote(mcpKey)}` : request.instructions;
    let title: string;
    let attachments: Attachment[];
    let prompt: string;
    if (request.kind === 'message') {
      title = shortTitle(`${request.message.authorName}: ${request.message.content || 'attachment'}`);
      attachments = request.message.attachments;
      prompt = forwardedMessagePrompt(request.message, request.opener, instructions);
    } else if (request.kind === 'mention') {
      title = shortTitle(request.text || request.context.repliedTo?.content || 'Discord request');
      attachments = [...request.message.attachments, ...(request.context.repliedTo?.attachments ?? [])];
      prompt = mentionPrompt(
        { text: request.text, link: request.message.link, attachments: request.message.attachments },
        request.context,
        request.opener,
        instructions
      );
    } else {
      title = shortTitle(request.task);
      attachments = request.attachments;
      prompt = taskPrompt(request.task, request.opener, instructions);
    }

    const task = await devin.startTask({
      prompt,
      title,
      attachments,
      requestedBy: request.opener,
      guildId: request.guildId,
      maxAcu: request.maxAcu
    });
    const source = forwarded ? ` from ${forwarded.link}` : '';
    const intro = `**${title}**\nStarted by <@${request.opener.discordId}>${source}\n${task.url}`;
    let threadId: string;
    if (request.kind === 'mention' && request.inThread) {
      threadId = request.channelId;
      await this.post(threadId, intro);
    } else if (request.kind === 'mention' && request.threadOnMessage) {
      threadId = await this.chat.createThreadOnMessage(request.channelId, request.message.id, `Devin: ${title}`);
      await this.post(threadId, intro);
    } else {
      threadId = await this.chat.createTaskThread(
        request.channelId,
        `Devin: ${title}`,
        intro,
        request.privateThread ? { private: true } : undefined
      );
    }
    this.store.insert({
      taskId: task.id,
      guildId: request.guildId,
      threadId,
      sourceMessageId: forwarded?.id ?? null,
      openerId: request.opener.discordId,
      title,
      url: task.url,
      mcpKeyHash: mcpKey ? sha256(mcpKey) : null
    });
    await this.chat.addThreadMember(threadId, request.opener.discordId).catch((error) => {
      console.error(`Adding ${request.opener.discordId} to thread ${threadId} failed:`, error);
    });
    const aside = this.ignorePrefix
      ? ` Messages starting with \`${this.ignorePrefix}\` are not forwarded.`
      : '';
    await this.post(
      threadId,
      `Devin is on it. Reply in this thread to give it feedback, images included.${aside}`,
      undefined,
      controlButtons(task.id)
    );
    return { started: true, threadId, url: task.url };
  }

  task(threadId: string) {
    return this.store.byThread(threadId);
  }

  /** The task started from this message, unless its thread was deleted: then the message may start a new one. */
  async taskForMessage(messageId: string): Promise<TaskRow | null> {
    const row = this.store.bySourceMessage(messageId);
    if (!row || (await this.chat.threadExists(row.threadId))) return row;
    this.store.releaseSource(row.taskId);
    return null;
  }

  /** Ends the Devin session for good; the thread gets no more syncs or replies. */
  async stop(row: TaskRow, by: Person) {
    const devin = this.requireDevin(row);
    await devin.terminate(row.taskId);
    this.store.update(row.taskId, { stoppedBy: by.discordId, active: false, stateLabel: 'stopped' });
    await this.post(row.threadId, `Stopped by <@${by.discordId}>.`);
  }

  /** Puts the session to sleep; the next forwarded reply wakes it. */
  async sleep(row: TaskRow, by: Person) {
    const devin = this.requireDevin(row);
    await devin.sleep(row.taskId);
    this.store.update(row.taskId, { sleptBy: by.discordId, stateLabel: SLEEP_LABEL });
    await this.post(row.threadId, `Put to sleep by <@${by.discordId}>. A reply in this thread wakes Devin.`);
  }

  /** Starts a Devin Review of `prUrl` with the server's Devin key. */
  async requestReview(guildId: string, prUrl: string) {
    const devin = this.devin(guildId);
    if (!devin) throw new Error('Devin is not set up in this server.');
    await devin.requestReview(prUrl);
  }

  /** Posts a bot notice in a task thread. */
  async notify(threadId: string, content: string) {
    await this.post(threadId, content);
  }

  private requireDevin(row: TaskRow) {
    const devin = row.guildId ? this.devin(row.guildId) : null;
    if (!devin) throw new Error('Devin is not set up in this server.');
    return devin;
  }

  /** Forwards a thread message to the thread's task. False if none. */
  async forward(
    threadId: string,
    from: Person,
    text: string,
    attachments: Attachment[]
  ): Promise<boolean> {
    const row = this.store.byThread(threadId);
    if (!row?.guildId || row.stoppedBy) return false;
    const devin = this.requireDevin(row);
    // A message wakes a sleeping session (Devin API v3, Archive Session).
    await devin.sendMessage(row.taskId, {
      text: text.trim() || '(see the attached files)',
      attachments,
      from
    });
    if (row.sleptBy) {
      // Sleep archived the session; take it back out of the archive now it's awake.
      await devin.unarchive(row.taskId).catch((error) => {
        console.error(`Unarchiving task ${row.taskId} failed:`, error);
      });
      this.store.update(row.taskId, { sleptBy: null, active: true, activityAt: Date.now() });
    } else {
      this.store.update(row.taskId, { active: true, activityAt: Date.now() });
    }
    return true;
  }

  findLinkSession(guildId: string, code: string, since: number) {
    const devin = this.devin(guildId);
    if (!devin) throw new Error('Devin is not set up in this server.');
    return devin.findLinkSession(code, since);
  }

  recent(guildId: string, limit = 10) {
    return this.store.recent(guildId, limit);
  }

  async syncAll() {
    for (const row of this.store.active()) {
      if (row.guildId && this.keyRejected(row.guildId)) continue;
      try {
        if (!row.guildId || !this.devin(row.guildId)) {
          // No server or no Devin key: sync can never run, so stop counting it as active.
          this.store.update(row.taskId, { active: false, stateLabel: 'Devin not set up' });
          console.log(`Task ${row.taskId} stopped syncing: Devin is not set up in its server.`);
          continue;
        }
        if (!(await this.chat.threadExists(row.threadId))) {
          // Its thread was deleted: nowhere to relay to, so stop polling it.
          this.store.update(row.taskId, { active: false, stateLabel: 'thread deleted' });
          console.log(`Task ${row.taskId} stopped syncing: its thread ${row.threadId} was deleted.`);
          continue;
        }
        await this.sync(row);
        this.transientFailures.delete(row.taskId);
        if (!this.acceptedKeys.has(row.guildId)) {
          this.acceptedKeys.add(row.guildId);
          this.onKeyStatus(row.guildId, false);
        }
      } catch (error) {
        const devin = row.guildId ? this.devin(row.guildId) : null;
        if (row.guildId && devin && isKeyRejected(error)) {
          this.rejectedKeys.set(row.guildId, devin);
          this.acceptedKeys.delete(row.guildId);
          this.onKeyStatus(row.guildId, true);
          console.error(
            `Devin rejected the API key of server ${row.guildId}; its tasks aren't polled until a new key is saved:`,
            error
          );
          continue;
        }
        if (isTransient(error)) {
          const failures = (this.transientFailures.get(row.taskId) ?? 0) + 1;
          this.transientFailures.set(row.taskId, failures);
          if (failures < TRANSIENT_FAILURES_BEFORE_ERROR) {
            console.warn(`Syncing task ${row.taskId} failed, retrying next poll:`, error);
            continue;
          }
        }
        console.error(`Syncing task ${row.taskId} failed:`, error);
      }
    }
  }

  /** True while the server's current Devin client is the one whose key was rejected. */
  private keyRejected(guildId: string) {
    const rejected = this.rejectedKeys.get(guildId);
    if (!rejected) return false;
    if (rejected === this.devin(guildId)) return true;
    this.rejectedKeys.delete(guildId);
    return false;
  }

  /** Relays new Devin messages, PRs and status changes into the thread. */
  async sync(row: TaskRow) {
    if (!row.guildId || this.syncing.has(row.taskId)) return;
    const devin = this.devin(row.guildId);
    if (!devin) return;
    this.syncing.add(row.taskId);
    try {
      const update = await devin.getUpdate(row.taskId, row.cursor);
      const known = new Set(row.pullRequests);
      const changed = update.messages.length > 0 || update.stateLabel !== row.stateLabel;
      const pullRequests = [...row.pullRequests];
      for (const message of update.messages) {
        // A new PR Devin links in its own message is announced by pinging on that message.
        const linked = update.pullRequests.filter((url) => !known.has(url) && message.text.includes(url));
        await this.relay(devin, row, message, linked.length ? row.openerId : undefined);
        for (const url of linked) {
          known.add(url);
          pullRequests.push(url);
        }
        this.store.update(row.taskId, { cursor: message.id, ...(linked.length ? { pullRequests } : {}) });
      }
      for (const url of update.pullRequests) {
        if (known.has(url)) continue;
        await this.post(row.threadId, `**Pull request:** ${url}`, row.openerId);
        known.add(url);
        pullRequests.push(url);
        this.store.update(row.taskId, { pullRequests });
      }
      const announcement = stateAnnouncement(
        row.stateLabel,
        update.state,
        update.stateLabel,
        'Devin'
      );
      // Stopped while this sync was in flight: don't revive it.
      if (this.store.byId(row.taskId)?.stoppedBy) return update;
      if (announcement) await this.post(row.threadId, announcement, row.openerId);
      const now = Date.now();
      const activityAt = changed || pullRequests.length > row.pullRequests.length ? now : row.activityAt;
      const idle = update.state !== 'working' && now - activityAt >= IDLE_STOP_MS;
      if (idle && !isFinalState(update.state)) {
        console.log(`Task ${row.taskId} stopped syncing: no activity since ${new Date(activityAt).toISOString()}.`);
      }
      this.store.update(row.taskId, {
        cursor: update.cursor,
        stateLabel: update.stateLabel,
        active: !isFinalState(update.state) && !idle,
        activityAt
      });
      return update;
    } finally {
      this.syncing.delete(row.taskId);
    }
  }

  /** Posts a Devin message as a plain message from the bot, with its attached files uploaded to Discord. */
  private async relay(devin: DevinApi, row: TaskRow, message: AgentMessage, pingUserId?: string) {
    const files: DownloadedFile[] = [];
    const missing: string[] = [];
    for (const file of message.files) {
      try {
        files.push(await devin.downloadAttachment(file));
      } catch (error) {
        console.error(`Downloading attachment ${file.name} of task ${row.taskId} failed:`, error);
        missing.push(file.name);
      }
    }
    const lines = message.text ? [message.text] : [];
    if (missing.length) {
      lines.push(`_Couldn't upload ${missing.map((name) => `\`${name}\``).join(', ')}; see ${row.url}_`);
    }
    await this.post(row.threadId, lines.join('\n\n'), pingUserId, undefined, files);
  }

  private async post(
    channelId: string,
    content: string,
    pingUserId?: string,
    buttons?: ChatButton[],
    files?: DownloadedFile[]
  ) {
    const chunks = chunkMessage(pingUserId ? `<@${pingUserId}> ${content}` : content);
    if (!chunks.length) chunks.push('');
    for (let index = 0; index < chunks.length; index++) {
      const last = index === chunks.length - 1;
      await this.chat.send(
        channelId,
        chunks[index],
        index === 0 ? pingUserId : undefined,
        last ? buttons : undefined,
        last && files?.length ? files : undefined
      );
    }
  }
}
