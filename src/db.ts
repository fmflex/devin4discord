import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Schema migrations, applied in order and tracked in `pragma user_version`.
 * Never edit a released migration; append a new one.
 */
export const MIGRATIONS: string[] = [
  // 1: the single-server starter schema.
  `create table if not exists tasks (
     task_id text primary key,
     agent text not null,
     thread_id text not null unique,
     source_message_id text,
     opener_id text not null,
     title text not null,
     url text not null,
     state_label text,
     cursor text,
     pull_requests text not null default '[]',
     active integer not null default 1,
     created_at integer not null,
     updated_at integer not null
   );
   create index if not exists tasks_source_idx on tasks (source_message_id);
   create index if not exists tasks_active_idx on tasks (active, updated_at);`,

  // 2: multi-tenant servers. Older tasks get their guild_id backfilled from
  // Discord on start-up.
  `alter table tasks add column guild_id text;
   create index tasks_guild_opener_idx on tasks (guild_id, opener_id, created_at);

   create table guilds (
     guild_id text primary key,
     name text not null default '',
     task_channel_id text,
     instructions text not null default '',
     created_at integer not null,
     updated_at integer not null
   );

   create table guild_devin (
     guild_id text primary key references guilds (guild_id) on delete cascade,
     api_key_encrypted text not null,
     api_key_hint text not null,
     org_id text not null,
     default_repos text not null default '[]',
     user_map text not null default '{}',
     updated_at integer not null
   );

   create table guild_roles (
     guild_id text not null references guilds (guild_id) on delete cascade,
     role_id text not null,
     start_tasks integer not null default 0,
     reply integer not null default 0,
     manage_tasks integer not null default 0,
     settings integer not null default 0,
     max_acu integer,
     tasks_per_day integer,
     concurrent_tasks integer,
     primary key (guild_id, role_id)
   );

   create table guild_channels (
     guild_id text not null references guilds (guild_id) on delete cascade,
     channel_id text not null,
     primary key (guild_id, channel_id)
   );

   create table audit_log (
     id integer primary key autoincrement,
     guild_id text not null,
     actor_id text not null,
     actor_name text not null,
     action text not null,
     detail text not null default '',
     created_at integer not null
   );
   create index audit_log_guild_idx on audit_log (guild_id, id);

   create table web_sessions (
     id_hash text primary key,
     user_id text not null,
     username text not null,
     avatar text,
     guilds text not null default '[]',
     csrf_token text not null,
     created_at integer not null,
     expires_at integer not null
   );`,

  // 3: mentions, stop and sleep.
  `alter table tasks add column stopped_by text;
   alter table tasks add column slept_by text;
   alter table guilds add column context_messages integer not null default 10;
   alter table guilds add column mention_only_replies integer not null default 0;`,

  // 4: per-server MCP token (only its hash is stored).
  `create table guild_mcp (
     guild_id text primary key,
     token_hash text not null unique,
     token_hint text not null,
     created_at integer not null
   );`,

  // 5: channels the MCP token may post in outside task threads.
  `create table guild_mcp_post_channels (
     guild_id text not null references guilds (guild_id) on delete cascade,
     channel_id text not null,
     primary key (guild_id, channel_id)
   );`,

  // 6: channels the MCP token may read; empty = follow the Channels tab.
  `create table guild_mcp_read_channels (
     guild_id text not null references guilds (guild_id) on delete cascade,
     channel_id text not null,
     primary key (guild_id, channel_id)
   );`,

  // 7: per-task MCP key (hash only), so task-thread tools reach only the session they were handed to.
  `alter table tasks add column mcp_key_hash text;
   create unique index tasks_mcp_key_idx on tasks (mcp_key_hash);`,

  // 8: MCP read/post scope: 'custom' (the lists above) or 'bot' (wherever the bot's Discord permissions allow).
  `alter table guilds add column mcp_read_mode text not null default 'custom';
   alter table guilds add column mcp_post_mode text not null default 'custom';`,

  // 9: watched channels (auto-start tasks, send messages to a webhook) and the server's webhook.
  `create table guild_watch_channels (
     guild_id text not null references guilds (guild_id) on delete cascade,
     channel_id text not null,
     auto_start integer not null default 0,
     webhook integer not null default 0,
     anyone integer not null default 0,
     primary key (guild_id, channel_id)
   );
   alter table guilds add column watch_max_acu integer not null default 5;
   alter table guilds add column watch_tasks_per_day integer not null default 3;
   alter table guilds add column watch_concurrent_tasks integer not null default 1;

   create table guild_webhook (
     guild_id text primary key references guilds (guild_id) on delete cascade,
     url_encrypted text not null,
     url_hint text not null,
     secret_encrypted text,
     include_threads integer not null default 0,
     include_bots integer not null default 0,
     updated_at integer not null
   );`,
  // 10: `/devin merge`: the Merge PRs permission and each server's GitHub token.
  `alter table guild_roles add column merge_prs integer not null default 0;

   create table guild_github (
     guild_id text primary key references guilds (guild_id) on delete cascade,
     token_encrypted text not null,
     token_hint text not null,
     login text not null,
     updated_at integer not null
   );`,
  // 11: MCP tool groups a server switched off, comma-separated.
  `alter table guilds add column mcp_disabled_tools text not null default '';`,
  // 12: when Devin or the thread last did something, so idle tasks stop being polled.
  `alter table tasks add column activity_at integer not null default 0;
   update tasks set activity_at = created_at;`,
  // 13: when the sync loop last saw Devin reject the server's key; cleared when settings are saved.
  `alter table guild_devin add column key_rejected_at integer;`
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** Opens (creating if needed) and migrates the database. `path` may be ":memory:". */
export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('pragma journal_mode = wal; pragma foreign_keys = on;');
  migrate(db);
  return db;
}

export function migrate(db: DatabaseSync) {
  const { user_version: current } = db.prepare('pragma user_version').get() as {
    user_version: number;
  };
  for (let version = current; version < MIGRATIONS.length; version++) {
    db.exec('begin');
    try {
      db.exec(MIGRATIONS[version]);
      db.exec(`pragma user_version = ${version + 1}`);
      db.exec('commit');
    } catch (error) {
      db.exec('rollback');
      throw error;
    }
  }
}
