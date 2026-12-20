-- Marks come from UpMark (the school's marks app) through its API: where it is and the key to read it.
create table if not exists upmark_config (
  id         int primary key default 1 check (id = 1),
  url        text not null default '',
  api_key    text not null default '',
  updated_at timestamptz not null default now()
);
insert into upmark_config default values on conflict do nothing;

-- One score card link per student: PUBLIC_URL/s/<token>, sent in marks messages (the WhatsApp button).
-- The token is random and unguessable. Opening it sends the parent on to the child's report in UpMark;
-- upmark_url keeps UpMark's link so it is asked for only once. Deleting the row (or the student) retires the link.
create table if not exists scorecard_links (
  student_id int primary key references students(id) on delete cascade,
  token text not null unique,
  upmark_url text,
  created_at timestamptz not null default now(),
  last_opened_at timestamptz,
  opens int not null default 0
);
