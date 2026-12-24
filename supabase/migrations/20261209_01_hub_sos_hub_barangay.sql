-- WiFi hub: an SOS that came through a barangay hall's WiFi belongs to that hall's barangay.
-- The hall WiFi only reaches the area around the hall, so the phone is there. Before, the
-- barangay came from the phone's GPS first, which sent a test SOS to wherever the tester lives.
do $patch$
declare
  d text;
begin
  select pg_get_functiondef('public.hub_sync(text, text, jsonb)'::regprocedure) into d;
  if position('hub_sos_hub_barangay' in d) = 0 then
    d := replace(d,
      'values (r.uid, v_household, coalesce(public.barangay_at(v_lat, v_lng), r.barangay_id), r.barangay_id,',
      'values (r.uid, v_household, coalesce(g.barangay_id, public.barangay_at(v_lat, v_lng), r.barangay_id), r.barangay_id, -- hub_sos_hub_barangay');
    if position('hub_sos_hub_barangay' in d) = 0 then raise exception 'Could not patch hub_sync.'; end if;
    execute d;
  end if;
end
$patch$;

-- SOS from a hub that are still open move to the hub's barangay.
update public.sos_alerts a
   set barangay_id = w.barangay_id, updated_at = now()
  from public.hub_reports r
  join public.wifi_hubs w on w.hub_id = r.hub_id
 where r.alert_id = a.alert_id and a.status = 'active'
   and w.barangay_id is not null and a.barangay_id is distinct from w.barangay_id;
