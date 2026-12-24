-- The system covers more than Cordova now (San Roque and Tinago in Cebu City), so the message for a hazard
-- pin outside every covered barangay no longer names the town. Same words as the app.
-- Changes the wording of one function, nothing is deleted. Safe to run twice.
do $mig$
declare
  fn regprocedure := 'public.report_hazard(text,text,numeric,numeric,integer,text)'::regprocedure;
  def text := pg_get_functiondef(fn);
  old_text text := 'That spot is outside Cordova. Hazards can only be reported inside the municipality.';
  new_text text := 'That spot is outside the barangays this system covers. Hazards can only be reported inside a covered barangay.';
begin
  if position(new_text in def) = 0 then
    if position(old_text in def) = 0 then raise exception 'report_hazard changed; wording not updated.'; end if;
    execute replace(def, old_text, new_text);
  end if;
end $mig$;
