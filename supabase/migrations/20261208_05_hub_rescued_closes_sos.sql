-- WiFi hub: when the hall's answer is "✅ Rescued", the SOS is closed on the website
-- (status 'resolved', like finishing its ticket), so it leaves "Needs a ticket".
-- Only when no team ticket is still open for it: if staff already sent a team, the ticket
-- stays in charge and the hall's answer is only the "Hall: Rescued at …" note.
-- "🚑 Help is on the way" still only adds the note.
-- SOS already uploaded whose latest hall answer is Rescued are closed once, below.

do $patch$
declare d text;
begin
  d := pg_get_functiondef('public.hub_actions_sync(text,text,jsonb)'::regprocedure);
  if position('hub_rescued_closes' in d) = 0 then
    d := replace(d, $old$          v_result := 'updated';$old$,
$new$          -- hub_rescued_closes: Rescued closes the SOS unless a team ticket is still open.
          if v_status = 'rescued' and not exists (
               select 1 from public.dispatch_tickets t
                where t.source = 'sos' and t.source_ref = v_alert::text
                  and t.status not in ('resolved', 'cancelled')) then
            update public.sos_alerts s set status = 'resolved', closed_at = clock_timestamp(), updated_at = clock_timestamp()
             where s.alert_id = v_alert and s.status = 'active';
          end if;
          v_result := 'updated';$new$);
    if position('hub_rescued_closes' in d) = 0 then raise exception 'Could not patch hub_actions_sync.'; end if;
    execute d;
  end if;
end
$patch$;

-- SOS uploaded before this change whose latest hall answer is Rescued.
update public.sos_alerts s
   set status = 'resolved', closed_at = clock_timestamp(), updated_at = clock_timestamp()
 where s.status = 'active'
   and (select x.status from public.hub_actions x
         where x.alert_id = s.alert_id and x.kind = 'status' and x.result = 'updated'
         order by x.action_at desc limit 1) = 'rescued'
   and not exists (select 1 from public.dispatch_tickets t
                    where t.source = 'sos' and t.source_ref = s.alert_id::text
                      and t.status not in ('resolved', 'cancelled'));
