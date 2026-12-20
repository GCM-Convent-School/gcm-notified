-- Several numbers in one WhatsApp Business Account. meta_config.phone_number_id stays the number
-- notifications are sent from; every number here receives replies into the Inbox.
create table meta_numbers (
  phone_number_id text primary key,
  display_phone   text,
  verified_name   text,
  quality         text,
  status          text,
  name_status     text,
  test_number     boolean not null default false,   -- Meta's free test number: sends only to verified test recipients
  seen_in_account boolean not null default true,    -- false once the number is gone from the account
  checked_at      timestamptz not null default now()
);
insert into meta_numbers(phone_number_id) select phone_number_id from meta_config where phone_number_id <> '';

-- Inbox: which Meta number the parent wrote to (replies go from the same number)
alter table conversations add column meta_phone_id text;
drop index conversations_key;
create unique index conversations_key on conversations(channel, coalesce(number_id, 0), coalesce(meta_phone_id, ''), phone);
