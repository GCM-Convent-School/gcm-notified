-- Any approved template in the WhatsApp Business Account can be sent through the public API,
-- so the template list keeps every template Meta returns, with its text and number of {{n}} slots.
alter table meta_templates add column body text;
alter table meta_templates add column param_count int;
