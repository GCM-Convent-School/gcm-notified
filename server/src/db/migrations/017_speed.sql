-- Delivery ticks and parents' replies find a message by its WhatsApp id. WAHA sends either the full id
-- ("true_919…@c.us_3EB0…") or only its last part; matching on that last part used a leading-wildcard LIKE,
-- which read the whole table on every tick. These expression indexes make it a direct lookup.
create index if not exists messages_waha_tail on messages ((substring(waha_id from '[^_]+$')));
create index if not exists chat_messages_wa_tail on chat_messages ((substring(wa_id from '[^_]+$')));
-- Inbox: who a phone number belongs to (father and mother phones are already indexed)
create index if not exists students_student_phone on students(student_phone);
