-- assert_disaster_admin() with no barangay means "any administrator": a municipal admin passes it too.
do $mig$
declare d text; n text;
begin
  select pg_get_functiondef(p.oid) into d from pg_proc p join pg_namespace s on s.oid = p.pronamespace
  where s.nspname = 'public' and p.proname = 'assert_disaster_admin';
  n := replace(d, $s$(u.role::text = 'super_admin' and public.in_my_area(p_barangay))$s$,
                  $s$(u.role::text = 'super_admin' and (p_barangay is null or public.in_my_area(p_barangay)))$s$);
  if n = d then raise exception 'assert_disaster_admin not changed'; end if;
  execute n;
end $mig$;
