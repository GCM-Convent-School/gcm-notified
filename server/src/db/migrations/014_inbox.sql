-- Inbox: WhatsApp replies from parents (to the WAHA numbers and the Meta number), and the school's answers

create table conversations (
  id           serial primary key,
  channel      text not null check (channel in ('waha', 'meta')),
  number_id    int references wa_numbers(id) on delete cascade,   -- WAHA: the number they wrote to (replies go from it); Meta: null
  phone        text not null,                                     -- 91XXXXXXXXXX
  chat_id      text not null,                                     -- where replies are sent (may be an @lid id on WAHA)
  name         text,                                              -- their WhatsApp profile name
  status       text not null default 'open' check (status in ('open', 'closed')),
  tag          text check (tag in ('useful', 'not_useful')),           -- decides what is deleted first when the inbox grows too big
  unread       int not null default 0,
  last_at      timestamptz,
  last_in_at   timestamptz,                                       -- Meta: free text is allowed for 24 h after this
  last_preview text,
  last_direction text,
  auto_replied_at timestamptz,
  created_at   timestamptz not null default now()
);
create unique index conversations_key on conversations(channel, coalesce(number_id, 0), phone);
create index conversations_recent on conversations(last_at desc nulls last);

create table chat_messages (
  id              bigserial primary key,
  conversation_id int not null references conversations(id) on delete cascade,
  direction       text not null check (direction in ('in', 'out')),
  kind            text not null default 'text',     -- text | image | video | audio | document | sticker | location | template | reaction | other
  body            text not null default '',
  media_id        int references media(id) on delete set null,
  wa_id           text,
  reply_to_wa_id  text,                              -- the message they replied to
  reply_to_body   text,                              -- its text when it came in (a notification, or an earlier chat message)
  status          text,                              -- out: sent | delivered | read | failed
  error           text,
  sent_by         text,                              -- out: admin | auto
  created_at      timestamptz not null default now()
);
create index chat_messages_thread on chat_messages(conversation_id, id);
create unique index chat_messages_in_wa on chat_messages(wa_id) where direction = 'in' and wa_id is not null;   -- webhook retries
create index chat_messages_out_wa on chat_messages(wa_id) where direction = 'out' and wa_id is not null;
