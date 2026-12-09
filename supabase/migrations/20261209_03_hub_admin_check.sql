-- WiFi hub: "Forgot PIN?" on the hall laptop.
-- The hall laptop asks: is the person who just signed in an active admin of THIS hub's barangay
-- (or a super admin)? Only then may it set a new staff PIN. Read only: changes nothing.
-- Called by the hub with the signed-in admin's token, plus the hub's own id and secret.
create or replace function public.hub_admin_check(p_hub_id text, p_key text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare h public.wifi_hubs; v_name text;
begin
  select * into h from public.wifi_hubs
   where hub_id = p_hub_id and active
     and key_hash = encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex');
  if not found then
    raise exception 'This hub is not paired any more. Pair it again.' using errcode = '42501';
  end if;
  perform public.assert_disaster_admin(h.barangay_id);
  select nullif(btrim(concat_ws(' ', u.f_name, u.l_name)), '') into v_name from public.users u where u.uid = auth.uid();
  return jsonb_build_object('ok', true, 'admin', coalesce(v_name, 'Barangay admin'));
end;
$$;

revoke all on function public.hub_admin_check(text, text) from public, anon;
grant execute on function public.hub_admin_check(text, text) to authenticated;
