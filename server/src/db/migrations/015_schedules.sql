-- Batch schedules: recurring special notifications defined by the admin (rows, not hard-coded crons).
-- A schedule = a batch of classes/sections + when it repeats + what it sends. Only kind 'marks' is wired up
-- (one marks summary per student since the batch's last run); other kinds (fees…) can reuse the same rows.

create table notification_schedules (
  id            serial primary key,
  kind          text not null default 'marks',          -- which notification: 'marks' (later e.g. 'fees')
  name          text not null,                          -- the batch, e.g. "Primary wing"
  group_ids     int[] not null default '{}',             -- Frappe classes / sections (contact_groups); a class includes its sections
  recurrence    jsonb not null,                          -- {mode:'weekly',days:[5]} | {mode:'every',every:14,start:'2026-12-18'} | {mode:'monthly',day:1|'last'}
  send_time     text not null default '17:00',           -- HH:MM, app timezone
  skip_holidays boolean not null default true,
  enabled       boolean not null default true,
  template      text not null,                           -- the WAHA message (Meta sends its approved template instead)
  options       jsonb not null default '{}',             -- kind-specific extras (unused for marks)
  next_run_at   timestamptz,                             -- the next slot the scheduler will run; null while off
  enabled_at    timestamptz,                             -- last switched on: a window never reaches back past a pause
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create unique index notification_schedules_name on notification_schedules(kind, lower(name));
create index notification_schedules_due on notification_schedules(next_run_at) where enabled;

create table schedule_runs (
  id          serial primary key,
  schedule_id int not null references notification_schedules(id) on delete cascade,
  slot        timestamptz,                               -- the scheduled time this run is for; null = "Run now"
  run_day     date not null,                             -- local day it ran
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  ok          boolean,                                   -- null while running
  manual      boolean not null default false,
  since       text,                                      -- Frappe time range covered
  until       text,
  campaign_id int references campaigns(id) on delete set null,
  summary     jsonb
);
-- A slot runs once, and a schedule never runs twice at the same time (also across app instances)
create unique index schedule_runs_slot on schedule_runs(schedule_id, slot) where slot is not null;
create unique index schedule_runs_running on schedule_runs(schedule_id) where finished_at is null;
create index on schedule_runs(schedule_id, id desc);
