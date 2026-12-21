-- A batch can read UpMark earlier than it sends: e.g. prepare from 01:00 (retried every 15 minutes until 03:00)
-- and the messages go out at 05:00. The scheduler's slot is the prepare time; send_time is when parents get it.
alter table notification_schedules add column if not exists prepare_time text;   -- HH:MM, app timezone; null = prepare and send at send_time
