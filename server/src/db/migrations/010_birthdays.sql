-- Birthday wishes: one run per day (plus "send now"), and who was wished which year so nobody gets two
create table birthday_runs (
  id          serial primary key,
  run_day     date not null,             -- local day the run belongs to (the birthday)
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  ok          boolean,
  manual      boolean not null default false,
  campaign_id int references campaigns(id) on delete set null,
  summary     jsonb
);
create index on birthday_runs(run_day desc);

create table birthday_sent (
  student_id  int not null references students(id) on delete cascade,
  year        int not null,
  campaign_id int references campaigns(id) on delete set null,
  wish        int not null,              -- which of the wishes (1-5) the child got
  sent_at     timestamptz not null default now(),
  primary key (student_id, year)
);
