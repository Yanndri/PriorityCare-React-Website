-- Every hall knows every barangay, and a hub can move to another barangay (Dec 24, 2026).
-- Three parts. Nothing is deleted, and running this file twice is safe.
--
-- 1. [HUB-VISITORS] hub_visitors: what the hall laptop also copies about people from OTHER barangays,
--    so a visitor's Bluetooth SOS has a name and number, and their rescuers can connect to the hall.
--    Only what a rescue needs: name, mobile number, family, special needs, home pin.
--    Left out on purpose: birthdate, full address, sitio, landmark, emergency contact, email.
--    Only a paired hub (its id and secret) can ask for it.
create or replace function public.hub_visitors(p_hub_id text, p_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $$
declare h public.wifi_hubs;
begin
  h := public.hub_auth(p_hub_id, p_key);
  if h.barangay_id is null then
    raise exception 'NO_BARANGAY: this hub is not linked to a barangay. Pair it again.' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'residents', coalesce((
      select jsonb_agg(jsonb_build_object(
        'uid', u.uid,
        'name', trim(concat_ws(' ', u.f_name, u.m_name, u.l_name)),
        'contact', u.contact_no,
        'verified', u.is_verified,
        'mobility', r.mobility_status,
        'is_pregnant', d.is_pregnant,
        'needs', d.vulnerability_needs,
        'household_id', coalesce(d.household_id, (select hh.household_id from public.households hh where hh.head_uid = u.uid limit 1)),
        'lat', r.gps_lat,
        'lng', r.gps_long,
        'barangay_id', r.barangay_id,
        'barangay_name', b.barangay_name))
      from public.residents r
      join public.users u on u.uid = r.uid
      left join public.resident_profile_details d on d.resident_uid = r.uid
      left join public.barangays b on b.barangay_id = r.barangay_id
      where r.barangay_id is distinct from h.barangay_id
        and u.role::text = 'resident'
        and coalesce(u.account_status, 'active') = 'active'
        and u.archived_at is null), '[]'::jsonb),
    'members', coalesce((
      select jsonb_agg(jsonb_build_object(
        'member_id', m.member_id,
        'household_id', m.household_id,
        'name', m.full_name,
        'relationship', m.relationship,
        'age_group', m.age_group,
        'is_pregnant', m.is_pregnant,
        'mobility', m.mobility,
        'needs', m.needs))
      from public.household_members m
      join public.households hh on hh.household_id = m.household_id
      where hh.barangay_id is distinct from h.barangay_id), '[]'::jsonb),
    'teams', coalesce((
      select jsonb_agg(jsonb_build_object(
        'unit_id', ru.unit_id,
        'name', ru.unit_name,
        'capabilities', to_jsonb(coalesce(ru.capabilities, '{}'::text[])),
        'active', ru.is_active,
        'barangay_id', ru.barangay_id,
        'barangay_name', b.barangay_name))
      from public.rescue_units ru
      left join public.barangays b on b.barangay_id = ru.barangay_id
      where ru.barangay_id is distinct from h.barangay_id), '[]'::jsonb),
    -- Rescuers that hub_snapshot does not already send: not assigned to this barangay, not in one of its teams.
    'rescuers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'uid', u.uid,
        'name', trim(concat_ws(' ', u.f_name, u.l_name)),
        'contact', u.contact_no,
        'unit_id', t.unit_id,
        'barangay_id', b.barangay_id,
        'barangay_name', b.barangay_name))
      from public.users u
      left join lateral (
        select ru.unit_id, ru.barangay_id from public.rescue_unit_members m
          join public.rescue_units ru on ru.unit_id = m.unit_id
         where m.uid = u.uid order by ru.is_active desc, m.unit_id limit 1) t on true
      left join public.barangays b on b.barangay_id = coalesce(t.barangay_id, u.assigned_barangay_id)
      where u.role::text = 'rescuer'
        and coalesce(u.account_status, 'active') = 'active'
        and u.archived_at is null
        and u.assigned_barangay_id is distinct from h.barangay_id
        and not exists (select 1 from public.rescue_unit_members m
                          join public.rescue_units ru on ru.unit_id = m.unit_id
                         where m.uid = u.uid and ru.barangay_id = h.barangay_id)), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.hub_visitors(text, text) from public;
grant execute on function public.hub_visitors(text, text) to anon, authenticated;

-- 2. [HUB-MOVE] hub_move: the hub serves another barangay from now on. It keeps its id and secret.
--    Two proofs are needed: the hub's own secret (only that laptop has it), and a signed-in admin of the
--    NEW barangay. The laptop also asks for the staff PIN first. Old SOS and check-ins keep the barangay
--    they were saved under.
create or replace function public.hub_move(p_hub_id text, p_key text, p_barangay_id integer)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare h public.wifi_hubs; v_name text;
begin
  h := public.hub_auth(p_hub_id, p_key);
  select b.barangay_name into v_name from public.barangays b where b.barangay_id = p_barangay_id;
  if v_name is null then raise exception 'Choose the barangay this hub will serve.' using errcode = '22023'; end if;
  perform public.assert_disaster_admin(p_barangay_id);
  update public.wifi_hubs set barangay_id = p_barangay_id, paired_by = auth.uid() where hub_id = h.hub_id;
  return jsonb_build_object('hub_id', h.hub_id, 'barangay_id', p_barangay_id, 'barangay_name', v_name);
end;
$$;
revoke all on function public.hub_move(text, text, integer) from public, anon;
grant execute on function public.hub_move(text, text, integer) to authenticated;

-- 3. [HUB-VISITORS] hub_actions_sync: a visitor's check-in at the hall is accepted. It is saved under the
--    barangay the person LIVES in, like every other check-in, so their own admin sees they are safe.
--    For the hub's own residents nothing changes.
do $patch$
declare d text;
begin
  d := pg_get_functiondef('public.hub_actions_sync(text,text,jsonb)'::regprocedure);
  if position('v_home' in d) = 0 then
    d := replace(d, $old$if v_uid is null or not exists (select 1 from public.residents r where r.uid = v_uid and r.barangay_id = h.barangay_id) then$old$,
      $new$select coalesce(r.barangay_id, h.barangay_id) into v_home from public.residents r where r.uid = v_uid;
        if not found then$new$);
    d := replace(d, $old$That resident is not in this hub''s barangay.$old$, $new$That resident is not registered on the website.$new$);
    d := replace(d, $old$values (v_uid, h.barangay_id, v_center$old$, $new$values (v_uid, v_home, v_center$new$);
    d := replace(d, $old$values (m.member_id, h.barangay_id, v_center$old$, $new$values (m.member_id, v_home, v_center$new$);
    d := replace(d, $old$'', h.barangay_id, v_count - v_people$old$, $new$'', v_home, v_count - v_people$new$);
    d := replace(d, $old$values (v_uid, v_household, h.barangay_id,$old$, $new$values (v_uid, v_household, v_home,$new$);
    d := replace(d, $old$where e.barangay_id = h.barangay_id and e.status = 'active'$old$, $new$where e.barangay_id = v_home and e.status = 'active'$new$);
    d := replace(d, $old$v_people integer;$old$, $new$v_people integer; v_home integer;$new$);
    -- Every place must have been changed: "h.barangay_id" is left only inside the coalesce above.
    if (length(d) - length(replace(d, 'v_home', ''))) / length('v_home') <> 7
       or (length(d) - length(replace(d, 'h.barangay_id', ''))) / length('h.barangay_id') <> 1 then
      raise exception 'Could not patch hub_actions_sync.';
    end if;
    execute d;
  end if;
end
$patch$;
