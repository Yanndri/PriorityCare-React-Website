-- Town level (re-oral, Dec 2026): PriorityCare is no longer Cordova-only.
-- Each barangay belongs to a municipality/city. A "municipal admin" is a super_admin account with
-- users.assigned_municipality_id set: it sees and manages only its own town's barangays.
-- A super_admin with no municipality (the province/system super admin) still sees everything.
-- Nothing is dropped; existing functions are rewritten in place so their settings stay the same.

create table if not exists public.municipalities (
  municipality_id integer primary key,
  municipality_name text not null unique,
  province text not null default 'Cebu',
  center_lat numeric,
  center_lng numeric
);
alter table public.municipalities enable row level security;
do $$ begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'municipalities' and policyname = 'municipalities_read') then
    create policy municipalities_read on public.municipalities for select using (true);
  end if;
end $$;
grant select on public.municipalities to anon, authenticated;

insert into public.municipalities (municipality_id, municipality_name, province, center_lat, center_lng) values
  (1, 'Cordova', 'Cebu', 10.2526, 123.9496),
  (2, 'Cebu City', 'Cebu', 10.2966, 123.9017)
on conflict (municipality_id) do nothing;

alter table public.barangays add column if not exists municipality_id integer references public.municipalities (municipality_id);
update public.barangays set municipality_id = 1 where municipality_id is null;
alter table public.barangays alter column municipality_id set default 1;
alter table public.barangays alter column municipality_id set not null;

alter table public.users add column if not exists assigned_municipality_id integer references public.municipalities (municipality_id);

-- True when the signed-in super admin may see this barangay: a province super admin (no
-- municipality) sees every barangay; a municipal admin only the barangays of its own town.
create or replace function public.in_my_area(p_barangay integer)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.users u
    where u.uid = auth.uid() and u.account_status = 'active' and u.role::text = 'super_admin'
      and (u.assigned_municipality_id is null
        or exists (select 1 from public.barangays b
                   where b.barangay_id = p_barangay and b.municipality_id = u.assigned_municipality_id))
  );
$$;
grant execute on function public.in_my_area(integer) to authenticated;

-- The signed-in staff member's town (null for barangay admins and the province super admin).
create or replace function public.my_municipality()
returns integer language sql stable security definer set search_path = public as $$
  select coalesce(u.assigned_municipality_id, b.municipality_id)
  from public.users u left join public.barangays b on b.barangay_id = u.assigned_barangay_id
  where u.uid = auth.uid();
$$;
grant execute on function public.my_municipality() to authenticated;

-- Rewrites existing functions in place (CREATE OR REPLACE keeps owner, grants, security, search_path).
do $mig$
declare
  r record; d text; n text;
begin
  for r in
    select p.oid, p.proname from pg_proc p join pg_namespace s on s.oid = p.pronamespace
    where s.nspname = 'public' and p.proname in (
      'get_disaster_event_register', 'get_dispatch_board', 'get_operational_timeline',
      'get_preemptive_evacuation_board', 'get_rescue_reconciliation', 'staff_can_access_barangay',
      'assert_disaster_admin', 'assert_resident_edit_access', 'can_send_unit',
      'get_household_edit_details', 'can_manage_center_people', 'guard_users_privileged_columns')
  loop
    d := pg_get_functiondef(r.oid);
    n := d;
    if n ~ 'in_my_area' or n ~ 'assigned_municipality_id' then continue; end if; -- already done
    case r.proname
      when 'staff_can_access_barangay' then
        n := replace(n, $s$u.role::text = 'super_admin'$s$, $s$(u.role::text = 'super_admin' and public.in_my_area(p_barangay))$s$);
      when 'assert_disaster_admin' then
        n := replace(n, $s$u.role::text = 'super_admin'$s$, $s$(u.role::text = 'super_admin' and public.in_my_area(p_barangay))$s$);
      when 'assert_resident_edit_access' then
        n := replace(n, $s$actor.role::text = 'super_admin'$s$, $s$(actor.role::text = 'super_admin' and public.in_my_area(resident.barangay_id))$s$);
      when 'can_send_unit' then
        n := replace(n, $s$u.role::text = 'super_admin'$s$, $s$(u.role::text = 'super_admin' and public.in_my_area(un.barangay_id))$s$);
      when 'get_household_edit_details' then
        n := replace(n, $s$actor.role::text = 'super_admin'$s$, $s$(actor.role::text = 'super_admin' and public.in_my_area(h.barangay_id))$s$);
      when 'can_manage_center_people' then
        n := replace(n, $s$public.is_active_super_admin()$s$,
          $s$public.in_my_area((select c2.barangay_id from public.evacuation_centers c2 where c2.center_id = p_center_id))$s$);
      when 'guard_users_privileged_columns' then
        n := replace(n, $s$or new.assigned_barangay_id is not null$s$,
          $s$or new.assigned_barangay_id is not null
       or new.assigned_municipality_id is not null$s$);
        n := replace(n, $s$or new.assigned_barangay_id is distinct from old.assigned_barangay_id then$s$,
          $s$or new.assigned_barangay_id is distinct from old.assigned_barangay_id
       or new.assigned_municipality_id is distinct from old.assigned_municipality_id then$s$);
      when 'get_preemptive_evacuation_board' then
        n := regexp_replace(n, $s$v_scope is null or ([a-z_]+\.[a-z_]+) = v_scope$s$,
          $s$(v_scope is null and public.in_my_area(\1)) or \1 = v_scope$s$, 'g');
        n := replace(n, $s$    v_scope := p_barangay;$s$,
          $s$    if p_barangay is not null and not public.in_my_area(p_barangay) then
      raise exception 'That barangay is outside your area.' using errcode = '42501';
    end if;
    v_scope := p_barangay;$s$);
      else
        n := regexp_replace(n,
          $s$(actor_role = 'super_admin'|is_super) or (coalesce\([^)]*\)|[a-z_]+\.[a-z_]+|barangay_id) = actor_barangay$s$,
          $s$((\1) and public.in_my_area(\2)) or \2 = actor_barangay$s$, 'g');
    end case;
    if n = d then raise exception 'No change made to %', r.proname; end if;
    execute n;
  end loop;
end $mig$;

-- Household and resident-detail policies: same rule as staff_can_access_barangay.
alter policy "Administrators read assigned households" on public.households using (
  exists (select 1 from public.users actor
          where actor.uid = auth.uid() and actor.account_status = 'active'
            and ((actor.role::text = 'super_admin' and public.in_my_area(households.barangay_id))
              or (actor.role::text = 'admin' and actor.assigned_barangay_id = households.barangay_id))));
alter policy "Administrators read assigned resident details" on public.resident_profile_details using (
  exists (select 1 from public.users actor join public.residents r on r.uid = resident_profile_details.resident_uid
          where actor.uid = auth.uid() and actor.account_status = 'active'
            and ((actor.role::text = 'super_admin' and public.in_my_area(r.barangay_id))
              or (actor.role::text = 'admin' and actor.assigned_barangay_id = r.barangay_id))));
