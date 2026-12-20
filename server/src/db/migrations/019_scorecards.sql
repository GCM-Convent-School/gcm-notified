-- One score card link per student: PUBLIC_URL/s/<token>, sent in marks messages. The token is random and
-- unguessable; the page shows only that child's marks. Deleting the row (or the student) retires the link.
create table if not exists scorecard_links (
  student_id int primary key references students(id) on delete cascade,
  token text not null unique,
  created_at timestamptz not null default now(),
  last_opened_at timestamptz,
  opens int not null default 0
);
