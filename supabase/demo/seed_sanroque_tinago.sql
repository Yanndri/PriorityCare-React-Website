-- San Roque and Tinago (Cebu City) for the re-oral demo at CTU (Dec 2026).
-- Real borders from PSA/NAMRIA via faeldon/philippines-json-maps (PSGC 2026-3Q, hires).
-- Made-up demo people (not real residents). Ids start with d0..d4 like the Cordova demo data.
-- Logins: admin.sanroque / admin.tinago / municipal.cebucity / municipal.cordova @prioritycare.local  Admin2026!
--         rescuer1|2.sanroque, rescuer1.tinago @prioritycare.local  Rescue2026!
--         residents 09950140001..8 (San Roque), 09950150001..6 (Tinago)  PIN 123456
begin;

create or replace function pg_temp.seed_login(p_id uuid, p_email text, p_password text) returns void
language plpgsql as $$
begin
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at, confirmation_token, recovery_token, email_change_token_new, email_change)
  values ('00000000-0000-0000-0000-000000000000', p_id, 'authenticated', 'authenticated', p_email,
    extensions.crypt(p_password, extensions.gen_salt('bf')), now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '')
  on conflict (id) do nothing;
  insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
  values (p_id::text, p_id, jsonb_build_object('sub', p_id::text, 'email', p_email, 'email_verified', true), 'email', now(), now(), now())
  on conflict (provider_id, provider) do nothing;
end $$;
create or replace function pg_temp.pick(arr text[], seed text) returns text language sql immutable as
$$ select arr[1 + abs(hashtext(seed)) % array_length(arr, 1)] $$;
create or replace function pg_temp.num(seed text, lo int, hi int) returns int language sql immutable as
$$ select lo + abs(hashtext(seed)) % (hi - lo + 1) $$;
create or replace function pg_temp.id(prefix text, a int, b int) returns uuid language sql immutable as
$$ select (prefix || '-0000-4000-8000-' || lpad(a::text, 6, '0') || lpad(b::text, 6, '0'))::uuid $$;

-- 1. The two barangays (ids 14 and 15), in Cebu City ------------------------------------
insert into public.barangays (barangay_id, barangay_name, psgc_code, center_lat, center_lng, area_sqkm, boundary, municipality_id) values
  (14, 'San Roque', 'PH0730600069', 10.294409, 123.90542, 0.450694, '{"type": "Polygon", "coordinates": [[[123.90963, 10.29598], [123.90612, 10.29839], [123.90381, 10.29877], [123.90381, 10.29762], [123.90367, 10.29566], [123.90152, 10.29051], [123.9015, 10.2905], [123.90365, 10.29133], [123.90704, 10.29122], [123.90963, 10.29598]]]}'::jsonb, 2),
  (15, 'Tinago', 'PH0730600084', 10.29876, 123.907896, 0.225019, '{"type": "Polygon", "coordinates": [[[123.91112, 10.29859], [123.91007, 10.30005], [123.90645, 10.30048], [123.90383, 10.30028], [123.90381, 10.29877], [123.90612, 10.29839], [123.90963, 10.29598], [123.91112, 10.29859]]]}'::jsonb, 2)
on conflict (barangay_id) do nothing;
select setval('public.barangays_barangay_id_seq', greatest((select max(barangay_id) from public.barangays), 15));

-- 2. Evacuation centers: CTU Main (big) and San Roque Barangay Hall (small); Tinago's covered court
insert into public.evacuation_centers (center_id, center_name, center_type, gps_lat, gps_long, capacity, status, updated_at, barangay_id, amenities) values
  (9114, 'CTU Main Campus Gymnasium', 'school', 10.297000, 123.906000, 300, 'active', now(), 14, '{Toilets,Water,Electricity,"Medical station"}'),
  (9124, 'San Roque Barangay Hall', 'barangay_hall', 10.294409, 123.90542, 25, 'active', now(), 14, '{Toilets,Water,Electricity}'),
  (9115, 'Tinago Covered Court', 'covered_court', 10.29876, 123.907896, 80, 'active', now(), 15, '{Toilets,Water}')
on conflict (center_id) do nothing;

-- 3. Staff: barangay admins, municipal admins, rescuers and rescue teams -------------------
select pg_temp.seed_login(pg_temp.id('d1000000', 14, 1), 'admin.sanroque@prioritycare.local', 'Admin2026!');
select pg_temp.seed_login(pg_temp.id('d1000000', 15, 1), 'admin.tinago@prioritycare.local', 'Admin2026!');
select pg_temp.seed_login(pg_temp.id('d1000000', 900, 2), 'municipal.cebucity@prioritycare.local', 'Admin2026!');
select pg_temp.seed_login(pg_temp.id('d1000000', 900, 1), 'municipal.cordova@prioritycare.local', 'Admin2026!');
insert into public.users (uid, role, email, f_name, l_name, contact_no, is_verified, account_status, assigned_barangay_id, assigned_municipality_id) values
  (pg_temp.id('d1000000', 14, 1), 'admin', 'admin.sanroque@prioritycare.local', 'Liza', 'Cabahug', '09960140001', true, 'active', 14, null),
  (pg_temp.id('d1000000', 15, 1), 'admin', 'admin.tinago@prioritycare.local', 'Ramon', 'Ybanez', '09960150001', true, 'active', 15, null),
  (pg_temp.id('d1000000', 900, 2), 'super_admin', 'municipal.cebucity@prioritycare.local', 'Teresa', 'Gonzaga', '09969000002', true, 'active', null, 2),
  (pg_temp.id('d1000000', 900, 1), 'super_admin', 'municipal.cordova@prioritycare.local', 'Arnel', 'Sumalinog', '09969000001', true, 'active', null, 1)
on conflict (uid) do nothing;

select pg_temp.seed_login(pg_temp.id('d2000000', 14, 1), 'rescuer1.sanroque@prioritycare.local', 'Rescue2026!');
select pg_temp.seed_login(pg_temp.id('d2000000', 14, 2), 'rescuer2.sanroque@prioritycare.local', 'Rescue2026!');
select pg_temp.seed_login(pg_temp.id('d2000000', 15, 1), 'rescuer1.tinago@prioritycare.local', 'Rescue2026!');
insert into public.users (uid, role, email, f_name, l_name, contact_no, is_verified, account_status, assigned_barangay_id) values
  (pg_temp.id('d2000000', 14, 1), 'rescuer', 'rescuer1.sanroque@prioritycare.local', 'Jerome', 'Alcoseba', '09970140001', true, 'active', 14),
  (pg_temp.id('d2000000', 14, 2), 'rescuer', 'rescuer2.sanroque@prioritycare.local', 'Kristine', 'Labra', '09970140002', true, 'active', 14),
  (pg_temp.id('d2000000', 15, 1), 'rescuer', 'rescuer1.tinago@prioritycare.local', 'Noel', 'Pacana', '09970150001', true, 'active', 15)
on conflict (uid) do nothing;
insert into public.responder_accreditations (uid, accreditation_no, organization, accredited_on, valid_until, trainings) values
  (pg_temp.id('d2000000', 14, 1), 'CDRRMO-CEBU-2026-1401', 'San Roque BDRRMC Emergency Response Team', '2026-01-15', '2028-01-15', '{bls,water_rescue}'),
  (pg_temp.id('d2000000', 14, 2), 'CDRRMO-CEBU-2026-1402', 'San Roque BDRRMC Emergency Response Team', '2026-01-15', '2028-01-15', '{bls}'),
  (pg_temp.id('d2000000', 15, 1), 'CDRRMO-CEBU-2026-1501', 'Tinago BDRRMC Emergency Response Team', '2026-01-15', '2028-01-15', '{bls,water_rescue}')
on conflict (uid) do nothing;
insert into public.rescue_units (unit_name, barangay_id, capabilities)
select x.n, x.b, x.c::text[] from (values ('San Roque Rescue Team', 14, '{"Stretcher / spineboard",Wheelchair,"First aid kit"}'),
                                         ('Tinago Rescue Team', 15, '{Boat,"Life vests","First aid kit"}')) x(n, b, c)
where not exists (select 1 from public.rescue_units r where r.unit_name = x.n);
insert into public.rescue_unit_members (unit_id, uid)
select r.unit_id, m.uid from public.rescue_units r
join (values ('San Roque Rescue Team', pg_temp.id('d2000000', 14, 1)), ('San Roque Rescue Team', pg_temp.id('d2000000', 14, 2)),
             ('Tinago Rescue Team', pg_temp.id('d2000000', 15, 1))) m(n, uid) on m.n = r.unit_name
on conflict do nothing;

-- 4. Households (head = resident account) with real pins inside each barangay ---------------
create temporary table names on commit drop as select
  array['Jose','Ramon','Eduardo','Roberto','Antonio','Rodel','Arnel','Danilo','Rogelio','Alfredo','Jerome','Christian','Joel','Noel','Ernesto','Felipe','Rolando','Carlo','Nestor','Jayson'] m,
  array['Maria','Rosario','Lourdes','Teresita','Gloria','Marites','Jocelyn','Analyn','Cristina','Remedios','Lorna','Elena','Josephine','Nenita','Kristine','Mylene','Divina','Erlinda','Rowena','Imelda'] f,
  array['Abellana','Alcoseba','Bacalso','Cabahug','Canete','Dabon','Enriquez','Gabucan','Igot','Jumao-as','Labra','Mendoza','Ompad','Pacana','Quijano','Rosales','Tabada','Ursal','Villamor','Ybanez','Alinsug','Cuizon','Diola','Gonzaga','Lumapas','Monterde','Patalinghug','Repuela','Sumalinog','Tecson'] l,
  array['Near the chapel','Beside the sari-sari store','Across the basketball court','Behind the barangay hall','Near the seawall','Blue gate by the main road','Next to the water pump','Near CTU gate','Green roof by the creek'] lm;
create temporary table pins (barangay_id int, i int, lat numeric, lng numeric) on commit drop;
insert into pins values
  (14,1,10.292616,123.9037),
  (14,2,10.295948,123.907463),
  (14,3,10.296161,123.903959),
  (14,4,10.296933,123.90472),
  (14,5,10.292347,123.902458),
  (14,6,10.291739,123.906631),
  (14,7,10.295994,123.905978),
  (14,8,10.29772,123.906435),
  (15,1,10.298861,123.910383),
  (15,2,10.298012,123.909477),
  (15,3,10.299771,123.905026),
  (15,4,10.299161,123.906965),
  (15,5,10.298584,123.908594),
  (15,6,10.298858,123.905839);

create temporary table demo_res on commit drop as
select b.barangay_id, b.barangay_name, p.i, p.lat, p.lng,
       pg_temp.id('d0000000', b.barangay_id, p.i) uid, pg_temp.id('d3000000', b.barangay_id, p.i) hh,
       g.sex, case g.sex when 'male' then pg_temp.pick(n.m, 'f' || b.barangay_id || '-' || p.i) else pg_temp.pick(n.f, 'f' || b.barangay_id || '-' || p.i) end f_name,
       pg_temp.pick(n.l, 'l' || b.barangay_id || '-' || p.i) l_name, pg_temp.pick(n.lm, 'm' || b.barangay_id || '-' || p.i) landmark,
       '0995' || lpad(b.barangay_id::text, 3, '0') || lpad(p.i::text, 4, '0') contact_no, p.i <= 6 is_verified,
       a.age, make_date(2026 - a.age, pg_temp.num('bm' || b.barangay_id || p.i, 1, 12), pg_temp.num('bd' || b.barangay_id || p.i, 1, 28)) birthdate,
       case when a.age < 60 then 'ambulatory' else (array['ambulatory','semi_ambulatory','non_ambulatory'])[pg_temp.num('mo' || b.barangay_id || p.i, 1, 3)] end mobility,
       'Sitio ' || (array['Lourdes','Riverside','Kalye Uno'])[pg_temp.num('s' || b.barangay_id || p.i, 1, 3)] sitio,
       (array['concrete','mixed','light'])[pg_temp.num('ht' || b.barangay_id || p.i, 1, 3)] house_type,
       (array['owner','owner','renter','boarder'])[pg_temp.num('te' || b.barangay_id || p.i, 1, 4)] tenure,
       pg_temp.pick(n.f || n.m, 'e' || b.barangay_id || p.i) || ' ' || pg_temp.pick(n.l, 'l' || b.barangay_id || '-' || p.i) emerg_name,
       '0998' || lpad(b.barangay_id::text, 3, '0') || lpad(p.i::text, 4, '0') emerg_no
from pins p join public.barangays b on b.barangay_id = p.barangay_id cross join names n
cross join lateral (select case when pg_temp.num('x' || b.barangay_id || p.i, 0, 1) = 0 then 'male' else 'female' end sex) g
cross join lateral (select (array[24,31,38,45,52,58,63,67,72,79])[pg_temp.num('a' || b.barangay_id || p.i, 1, 10)] age) a;

select pg_temp.seed_login(uid, public.resident_login_email(contact_no), '123456') from demo_res;
insert into public.users (uid, role, email, f_name, l_name, contact_no, is_verified, account_status)
select uid, 'resident', public.resident_login_email(contact_no), f_name, l_name, contact_no, is_verified, 'active' from demo_res
on conflict (uid) do nothing;
insert into public.residents (uid, barangay_id, sitio, sex, birthdate, mobility_status, emerg_contact_name, emerg_contact_no, gps_lat, gps_long)
select uid, barangay_id, sitio, sex::public.sex_type, birthdate, mobility::public.mobility_type, emerg_name, emerg_no, lat, lng
from demo_res on conflict (uid) do nothing;
insert into public.households (household_id, household_name, barangay_id, head_uid, sitio, house_type, tenure, floor_level)
select hh, l_name || ' Household', barangay_id, uid, sitio, house_type, tenure,
       case when house_type = 'light' then 'ground' else (array['ground','floor2'])[pg_temp.num('fl' || barangay_id || i, 1, 2)] end
from demo_res on conflict (household_id) do nothing;
insert into public.resident_profile_details (resident_uid, address, landmark, is_pregnant, vulnerability_needs, household_id)
select uid, sitio || ', ' || barangay_name || ', Cebu City, Cebu', landmark, false,
       case mobility when 'semi_ambulatory' then 'Uses a cane; needs help on stairs.' when 'non_ambulatory' then 'Cannot walk; needs a stretcher or wheelchair.' else '' end, hh
from demo_res on conflict (resident_uid) do nothing;
insert into public.resident_disabilities (resident_uid, disability_id)
select d.uid, t.disability_id from demo_res d join public.disability_types t on t.disability_name = 'Physical'
where d.mobility <> 'ambulatory' on conflict do nothing;
insert into public.sitios (barangay_id, sitio_name)
select distinct barangay_id, sitio from demo_res d
where not exists (select 1 from public.sitios s where s.barangay_id = d.barangay_id and s.sitio_name = d.sitio);

-- 5. 1-4 household members each (spouse, kids, a senior, sometimes an infant or a pregnant adult)
insert into public.household_members (member_id, household_id, full_name, relationship, sex, birthdate, age_group, is_pregnant, mobility, needs)
select pg_temp.id('d4000000', d.barangay_id * 100 + d.i, k), d.hh,
       case when r.sex = 'male' then pg_temp.pick(n.m, 'mm' || d.barangay_id || d.i || k) else pg_temp.pick(n.f, 'mf' || d.barangay_id || d.i || k) end || ' ' || d.l_name,
       r.rel, r.sex, make_date(2026 - r.yrs, pg_temp.num('mb' || d.barangay_id || d.i || k, 1, 10), 15), r.ag,
       r.ag = 'adult' and r.sex = 'female' and pg_temp.num('pg' || d.barangay_id || d.i || k, 1, 5) = 1,
       r.mob, case r.mob when 'bedridden' then 'Bedridden; needs a stretcher' when 'wheelchair' then 'Wheelchair user' else
         case r.ag when 'infant' then 'Infant; needs formula and diapers' when 'senior' then 'Maintenance medicine for hypertension' else '' end end
from demo_res d cross join names n cross join generate_series(1, 4) k
cross join lateral (
  select x.rel, x.sex, x.ag,
         case x.ag when 'infant' then pg_temp.num('y' || d.barangay_id || d.i || k, 0, 1) when 'child' then pg_temp.num('y' || d.barangay_id || d.i || k, 3, 15)
                   when 'adult' then pg_temp.num('y' || d.barangay_id || d.i || k, 19, 50) else pg_temp.num('y' || d.barangay_id || d.i || k, 61, 85) end yrs,
         case x.ag when 'senior' then (array['ambulatory','assisted','wheelchair','bedridden'])[pg_temp.num('mv' || d.barangay_id || d.i || k, 1, 4)]
                   when 'infant' then 'assisted' else 'ambulatory' end mob
  from (values (1,'Spouse',case d.sex when 'male' then 'female' else 'male' end,'adult'), (2,'Son','male','child'), (3,'Daughter','female','child'),
               (4,'Mother','female','senior'), (5,'Grandson','male','infant'), (6,'Daughter','female','adult')) x(o, rel, sex, ag)
  where x.o = 1 + (k + pg_temp.num('r' || d.barangay_id || d.i, 0, 5)) % 6
) r
where k <= pg_temp.num('k' || d.barangay_id || d.i, 1, 4)
on conflict (member_id) do nothing;
insert into public.member_disabilities (member_id, disability_id)
select m.member_id, t.disability_id from public.household_members m join public.disability_types t on t.disability_name = 'Physical'
where m.household_id in (select hh from demo_res) and m.mobility in ('wheelchair','bedridden') on conflict do nothing;

-- 6. The last 2 residents per barangay have an ID waiting for review (Verification demo)
insert into public.verification_documents (uid, type_id, file_url, review_status, id_number)
select uid, (array[1,2,8])[pg_temp.num('doc' || uid, 1, 3)], 'demo/' || uid || '/id-front.jpg', 'pending', 'DEMO-' || right(uid::text, 6)
from demo_res d where not is_verified and not exists (select 1 from public.verification_documents v where v.uid = d.uid);

notify pgrst, 'reload schema';
commit;
