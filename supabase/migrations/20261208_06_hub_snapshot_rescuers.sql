-- WiFi hub, rescuers offline (step 1): the barangay copy also carries this barangay's rescue
-- teams and rescuers, so the hall laptop can recognise a rescuer's phone with no internet
-- (the hall still approves each phone, see wifi-hub/server.mjs "Connect to hall").
--   teams:    unit_id, name, capabilities, active
--   rescuers: uid, name, contact, email, unit_id (their team in this barangay, or null)
-- A rescuer is included if assigned to this barangay or a member of one of its teams,
-- and the account is active and not archived. No passwords or keys are copied.

do $patch$
declare d text;
begin
  d := pg_get_functiondef('public.hub_snapshot(text,text)'::regprocedure);
  if position('''rescuers''' in d) = 0 then
    d := replace(d, $old$    'centers', coalesce(($old$,
$new$    'teams', coalesce((
      select jsonb_agg(jsonb_build_object(
        'unit_id', ru.unit_id,
        'name', ru.unit_name,
        'capabilities', to_jsonb(coalesce(ru.capabilities, '{}'::text[])),
        'active', ru.is_active
      ) order by ru.unit_name)
      from public.rescue_units ru
      where ru.barangay_id = v_brgy
    ), '[]'::jsonb),

    'rescuers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'uid', u.uid,
        'name', trim(concat_ws(' ', u.f_name, u.l_name)),
        'contact', u.contact_no,
        'email', u.email,
        'unit_id', (select m.unit_id from public.rescue_unit_members m
                      join public.rescue_units ru on ru.unit_id = m.unit_id
                     where m.uid = u.uid and ru.barangay_id = v_brgy
                     order by ru.is_active desc, m.unit_id limit 1)
      ) order by u.l_name, u.f_name)
      from public.users u
      where u.role::text = 'rescuer'
        and coalesce(u.account_status, 'active') = 'active'
        and u.archived_at is null
        and (u.assigned_barangay_id = v_brgy
             or exists (select 1 from public.rescue_unit_members m
                          join public.rescue_units ru on ru.unit_id = m.unit_id
                         where m.uid = u.uid and ru.barangay_id = v_brgy))
    ), '[]'::jsonb),

    'centers', coalesce(($new$);
    if position('''rescuers''' in d) = 0 then raise exception 'Could not patch hub_snapshot.'; end if;
    execute d;
  end if;
end
$patch$;
