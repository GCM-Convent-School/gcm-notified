-- Whether messages sent to the Meta numbers actually arrive: when Meta last called the webhook, last delivered a parent's
-- message, and the last call that had to be dropped (and why). Shown in Settings → Meta Cloud API → Receiving messages.
alter table meta_config add column if not exists webhook_last_at timestamptz;
alter table meta_config add column if not exists message_last_at timestamptz;
alter table meta_config add column if not exists webhook_dropped_at timestamptz;
alter table meta_config add column if not exists webhook_dropped_why text;   -- 'no_secret' | 'bad_signature'
