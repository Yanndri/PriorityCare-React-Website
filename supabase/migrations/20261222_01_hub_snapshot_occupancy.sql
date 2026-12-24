-- [CENTER-FULL] "Full, go next" on the hall laptop: the barangay copy also says how many people are already
-- inside each evacuation center, so the hall can count free spaces with no internet.
--   occupied: people checked in there now (the same count the website and the app show)
--   reserved: places held there for groups on their way
--   barangay_name: which barangay the center belongs to (the copy has every center in the city)
-- The hall adds the people it checks in itself after the copy was taken (centersNow in wifi-hub/server.mjs).
-- Without this file the hall still works, but it only counts the people it checked in itself.
-- Adds these three values to hub_snapshot and changes nothing else. Safe to run twice.

do $patch$
declare d text;
begin
  d := pg_get_functiondef('public.hub_snapshot(text,text)'::regprocedure);
  if position('recorded_facility_occupancy' in d) = 0 then
    d := replace(d, $old$'barangay_id', c.barangay_id$old$,
      $new$'barangay_id', c.barangay_id,
        'occupied', public.recorded_facility_occupancy(c.center_id),
        'reserved', public.reserved_facility_slots(c.center_id),
        'barangay_name', (select b.barangay_name from public.barangays b where b.barangay_id = c.barangay_id)$new$);
    if position('recorded_facility_occupancy' in d) = 0 then raise exception 'Could not patch hub_snapshot.'; end if;
    execute d;
  end if;
end
$patch$;
