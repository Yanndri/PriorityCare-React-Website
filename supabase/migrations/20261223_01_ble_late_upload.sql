-- [BLE-UPLOAD] A Bluetooth rescue that uploads late must not touch a NEWER SOS of the same resident.
-- relay_ble_sos answers "already_active" when the resident has an open SOS. If that open SOS was sent
-- after this rescue step happened, it is another emergency: leave it open and keep the step on record.
-- Changes one function, nothing is deleted. Safe to run twice.
do $mig$
declare
  def text;
  old_part text := E'      if v_alert is null then\n        v_result := ''skipped'';';
  new_part text := E'      -- [BLE-UPLOAD] The open SOS is newer than this step: another emergency, so do not touch it.\n'
    || E'      if rel->>''result'' = ''already_active'' and not exists (select 1 from public.hub_reports h where h.report_id = v_report)\n'
    || E'         and exists (select 1 from public.sos_alerts n where n.alert_id = v_alert and n.created_at > v_at) then\n'
    || E'        v_result := ''skipped''; v_reason := ''The resident sent a newer SOS after this rescue, so that one stays open.'';\n'
    || E'      elsif v_alert is null then\n        v_result := ''skipped'';';
begin
  def := replace(pg_get_functiondef('public.ble_rescuer_sync(text,text,jsonb)'::regprocedure), E'\r\n', E'\n');
  if position('stays open' in def) = 0 then
    if position(old_part in def) = 0 then raise exception 'ble_rescuer_sync changed; fix not applied.'; end if;
    execute replace(def, old_part, new_part);
  end if;
end $mig$;
