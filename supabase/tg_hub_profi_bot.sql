-- TG Studio Hub: private Profi.UZ Telegram bot measurements, no raw Telegram IDs.
-- Run after tg_hub_acquisition.sql, which supplies hub_private.metrics_access.
begin;
create table if not exists hub_private.profi_bot_users (
  user_key text primary key check(user_key ~ '^[a-f0-9]{64}$'),
  first_seen timestamptz not null
);
create table if not exists hub_private.profi_bot_events (
  update_id bigint primary key check(update_id>=0),
  user_key text not null references hub_private.profi_bot_users(user_key),
  event_at timestamptz not null,
  is_start boolean not null
);
create index if not exists profi_bot_event_at_idx on hub_private.profi_bot_events(event_at);
revoke all on hub_private.profi_bot_users,hub_private.profi_bot_events from public,anon,authenticated;
create or replace function public.tg_hub_record_profi_bot(p_update_id bigint,p_user_key text,p_is_start boolean)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare ts timestamptz:=clock_timestamp();
begin
  if p_update_id is null or p_update_id<0 or p_user_key is null or p_user_key !~ '^[a-f0-9]{64}$' or p_is_start is null then
    raise exception 'Invalid event' using errcode='22023';
  end if;
  insert into hub_private.profi_bot_users(user_key,first_seen) values(p_user_key,ts)
    on conflict(user_key) do nothing;
  insert into hub_private.profi_bot_events(update_id,user_key,event_at,is_start)
    values(p_update_id,p_user_key,ts,p_is_start) on conflict(update_id) do nothing;
end;$$;
revoke all on function public.tg_hub_record_profi_bot(bigint,text,boolean) from public,anon,authenticated;
grant execute on function public.tg_hub_record_profi_bot(bigint,text,boolean) to service_role;
create or replace function public.tg_hub_profi_bot_metrics(p_token text,p_from date,p_to date)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare start_at timestamptz; end_at timestamptz; result jsonb;
begin
  if p_token is null or length(p_token)<32 or length(p_token)>512 or not exists (
    select 1 from hub_private.metrics_access a where a.singleton and a.token_hash=encode(sha256(convert_to(p_token,'UTF8')),'hex')
  ) then raise exception 'Unauthorized' using errcode='42501'; end if;
  if p_from is null or p_to is null or p_from>p_to or p_to-p_from>31 then
    raise exception 'Invalid range' using errcode='22023';
  end if;
  start_at:=p_from::timestamp at time zone 'Asia/Tashkent';
  end_at:=(p_to+1)::timestamp at time zone 'Asia/Tashkent';
  with active as (select distinct user_key from hub_private.profi_bot_events where event_at>=start_at and event_at<end_at)
  select jsonb_build_object('from',p_from,'to',p_to,
    'activeUsers',(select count(*) from active),
    'newUsers',(select count(*) from active a join hub_private.profi_bot_users u using(user_key) where u.first_seen>=start_at and u.first_seen<end_at),
    'returningUsers',(select count(*) from active a join hub_private.profi_bot_users u using(user_key) where u.first_seen<start_at),
    'starts',(select count(*) from hub_private.profi_bot_events where event_at>=start_at and event_at<end_at and is_start),
    'trackedTotal',(select count(*) from hub_private.profi_bot_users)
  ) into result;
  return result;
end;$$;
revoke all on function public.tg_hub_profi_bot_metrics(text,date,date) from public,authenticated;
grant execute on function public.tg_hub_profi_bot_metrics(text,date,date) to anon;
commit;
