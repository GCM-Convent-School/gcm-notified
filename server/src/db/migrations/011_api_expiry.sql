-- API messages can carry their own deadline ("expires_in"); past it they are dropped, not sent late
alter table messages add column if not exists expires_at timestamptz;
create index if not exists messages_api_queued on messages(created_at) where status = 'queued' and api_key_id is not null;
