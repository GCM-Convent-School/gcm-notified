-- Meta conversations stored before 016 have no receiving number, so a new message from the same parent (which now
-- always carries the number it was sent to) would open a second thread. They were all on the one configured number.
update conversations c set meta_phone_id = m.phone_number_id
  from meta_config m
 where m.id = 1 and m.phone_number_id <> '' and c.channel = 'meta' and c.meta_phone_id is null
   and not exists (select 1 from conversations d where d.channel = 'meta' and d.phone = c.phone and d.meta_phone_id = m.phone_number_id);

-- Numbers learned only from a webhook are not confirmed to be in this WhatsApp account until "Find numbers" lists them
update meta_numbers set seen_in_account = false
 where display_phone is not null and verified_name is null and quality is null and status is null;
