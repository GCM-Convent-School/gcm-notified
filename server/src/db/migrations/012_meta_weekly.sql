-- Meta WhatsApp Cloud API as a second sending engine (approved templates only), and the Weekly Marks Report

-- One row: the Meta app's credentials. Kept out of the settings JSON so the token never reaches the browser.
create table meta_config (
  id              int primary key default 1 check (id = 1),
  phone_number_id text not null default '',
  waba_id         text not null default '',
  access_token    text not null default '',
  app_secret      text not null default '',   -- checks that webhook calls really come from Meta
  verify_token    text not null default md5(random()::text || clock_timestamp()::text),
  api_version     text not null default 'v21.0',
  per_second      int  not null default 5,
  updated_at      timestamptz not null default now()
);
insert into meta_config default values;

-- Approval status of our templates, as last read from Meta
create table meta_templates (
  name       text not null,
  language   text not null,
  status     text not null,                    -- APPROVED | PENDING | REJECTED | PAUSED | DISABLED | MISSING
  category   text,
  reason     text,
  checked_at timestamptz not null default now(),
  primary key (name, language)
);

alter table campaigns add column engine text not null default 'waha';  -- waha | meta
alter table campaigns add column meta_template jsonb;                   -- {name, language, use}
alter table messages add column template jsonb;                         -- Meta: {name, language, params[]}
create index messages_meta_queue on messages(id) where status = 'queued' and template is not null;

create table marks_weekly_runs (
  id          serial primary key,
  run_day     date not null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  ok          boolean,
  manual      boolean not null default false,
  since       text,                              -- Frappe time range covered
  until       text,
  campaign_id int references campaigns(id) on delete set null,
  summary     jsonb
);
create index on marks_weekly_runs(run_day desc);
