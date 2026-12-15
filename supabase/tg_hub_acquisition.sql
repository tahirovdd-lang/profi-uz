-- TG Studio Hub: aggregate-only registration and order statistics.
-- Run this file in Supabase SQL Editor as project owner.
-- After installation, set the SHA-256 hash of a new >=32-character secret in hub_private.metrics_access.
-- No user records, IDs, emails or phone numbers are returned.
begin;
create schema if not exists hub_private;
revoke all on schema hub_private from public, anon, authenticated;
create table if not exists hub_private.metrics_access (
  singleton boolean primary key default true check(singleton),
  token_hash text not null check(token_hash ~ '^[a-f0-9]{64}$')
);
revoke all on hub_private.metrics_access from public, anon, authenticated;
create or replace function public.tg_hub_acquisition(p_token text,p_from date,p_to date)
returns jsonb
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
  start_at timestamptz;
  end_at timestamptz;
  result jsonb;
begin
  if p_token is null or length(p_token)<32 or length(p_token)>512 or not exists (
    select 1 from hub_private.metrics_access a
    where a.singleton and a.token_hash=encode(sha256(convert_to(p_token,'UTF8')),'hex')
  ) then raise exception 'Unauthorized' using errcode='42501'; end if;
  if p_from is null or p_to is null or p_from>p_to or p_to-p_from>31 then
    raise exception 'Invalid range' using errcode='22023';
  end if;
  start_at:=p_from::timestamp at time zone 'Asia/Tashkent';
  end_at:=(p_to+1)::timestamp at time zone 'Asia/Tashkent';
  with regs as (
    select p.role,
      case when u.raw_user_meta_data->>'hub_source' in ('Google','Instagram','Telegram','Yandex','Direct','QR / referral','Other')
        then u.raw_user_meta_data->>'hub_source' else 'Unknown' end as source
    from auth.users u left join public.profiles p on p.id=u.id
    where u.confirmed_at>=start_at and u.confirmed_at<end_at
  ), by_source as (select source,count(*) n from regs group by source)
  select jsonb_build_object(
    'from',p_from,'to',p_to,
    'registrations',(select count(*) from regs),
    'clients',(select count(*) from regs where role='client'),
    'specialists',(select count(*) from regs where role='specialist'),
    'orders',(select count(*) from public.orders where created_at>=start_at and created_at<end_at),
    'completedOrders',(select count(*) from public.orders where created_at>=start_at and created_at<end_at and status='completed'),
    'sources',coalesce((select jsonb_object_agg(source,n) from by_source),'{}'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.tg_hub_acquisition(text,date,date) from public, authenticated;
grant execute on function public.tg_hub_acquisition(text,date,date) to anon;
commit;
-- Set your secret hash separately. Do not commit a secret to GitHub:
-- insert into hub_private.metrics_access(singleton,token_hash)
-- values(true,'YOUR_64_HEX_SHA256_HASH')
-- on conflict(singleton) do update set token_hash=excluded.token_hash;
