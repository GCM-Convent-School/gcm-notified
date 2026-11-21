-- Images sent through the public API: stored once per picture (content hash), kept out of the dashboard's media library
alter table media add column if not exists source text not null default 'upload';  -- upload | api
alter table media add column if not exists sha256 text;
create index if not exists media_api_sha on media(sha256) where source = 'api';
