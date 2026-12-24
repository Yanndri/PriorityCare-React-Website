-- Rescuers connect to the hall laptop by themselves, without staff pressing Allow (Dec 24, 2026).
-- Nothing existing is changed or deleted, and running this file twice is safe.
--
-- [HALL-CODE] Every rescuer account has a secret hall code. The website gives it to two places only: that
-- rescuer's own phone (while signed in) and the paired hall laptops (with the offline copy). On the hall WiFi,
-- with no internet, the laptop asks the phone a random question that only the code can answer. The code
-- itself is never sent over the WiFi, and it can't be used to sign in to the website or the app.
create table if not exists public.rescuer_hall_codes (
  uid uuid primary key references public.users(uid) on delete cascade,
  code text not null default replace(gen_random_uuid()::text, '-', '') check (code ~ '^[0-9a-f]{32}$'),
  created_at timestamptz not null default now()
);
-- Nobody reads this table directly, only the two functions below.
alter table public.rescuer_hall_codes enable row level security;
revoke all on public.rescuer_hall_codes from anon, authenticated;
comment on table public.rescuer_hall_codes is 'Secret code per rescuer, so their phone can connect to a barangay hall laptop with no internet. Delete a row to give that rescuer a new code.';

-- The signed-in rescuer's own code. Made the first time it is asked for.
create or replace function public.my_hall_code()
returns text
language plpgsql
security definer
set search_path to ''
as $$
declare v_code text;
begin
  if not exists (select 1 from public.users u where u.uid = auth.uid() and u.role::text = 'rescuer'
                   and coalesce(u.account_status, 'active') = 'active' and u.archived_at is null) then
    raise exception 'Only a rescuer has a hall code.' using errcode = '42501';
  end if;
  insert into public.rescuer_hall_codes (uid) values (auth.uid()) on conflict (uid) do nothing;
  select c.code into v_code from public.rescuer_hall_codes c where c.uid = auth.uid();
  return v_code;
end;
$$;
revoke all on function public.my_hall_code() from public, anon;
grant execute on function public.my_hall_code() to authenticated;

-- The codes of all active rescuers, for a paired hall laptop (its id and secret). A rescuer who has none yet gets
-- one here, so the laptop knows them even before they open the app.
create or replace function public.hub_rescuer_codes(p_hub_id text, p_key text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
begin
  perform public.hub_auth(p_hub_id, p_key);
  insert into public.rescuer_hall_codes (uid)
    select u.uid from public.users u
     where u.role::text = 'rescuer' and coalesce(u.account_status, 'active') = 'active' and u.archived_at is null
    on conflict (uid) do nothing;
  return coalesce((
    select jsonb_agg(jsonb_build_object('uid', c.uid, 'code', c.code))
      from public.rescuer_hall_codes c
      join public.users u on u.uid = c.uid
     where u.role::text = 'rescuer' and coalesce(u.account_status, 'active') = 'active' and u.archived_at is null), '[]'::jsonb);
end;
$$;
revoke all on function public.hub_rescuer_codes(text, text) from public;
grant execute on function public.hub_rescuer_codes(text, text) to anon, authenticated;
