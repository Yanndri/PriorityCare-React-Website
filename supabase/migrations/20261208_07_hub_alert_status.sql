-- WiFi hub: once the internet is back, the hub asks what the website did with the SOS it uploaded.
-- So the hall laptop and the rescuer phones stop showing an SOS the website already closed or
-- cancelled, and can show the team ticket on it.
create or replace function public.hub_alert_status(p_hub_id text, p_key text, p_report_ids text[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  h public.wifi_hubs;
begin
  h := public.hub_auth(p_hub_id, p_key);
  if p_report_ids is null or cardinality(p_report_ids) > 200 then
    raise exception 'Send 1 to 200 report ids at a time.';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'report_id', r.report_id,
      'alert_id', a.alert_id,
      'status', a.status,
      'closed_at', a.closed_at,
      'ticket_status', t.status,
      'team', u.unit_name))
      from public.hub_reports r
      join public.sos_alerts a on a.alert_id = r.alert_id
      left join lateral (
        select x.status, x.assigned_unit_id from public.dispatch_tickets x
         where x.source = 'sos' and x.source_ref = a.alert_id::text
         order by x.created_at desc limit 1) t on true
      left join public.rescue_units u on u.unit_id = t.assigned_unit_id
     where r.hub_id = h.hub_id and r.report_id = any(p_report_ids)
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.hub_alert_status(text, text, text[]) from public;
grant execute on function public.hub_alert_status(text, text, text[]) to anon, authenticated;
