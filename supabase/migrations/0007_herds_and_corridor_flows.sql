-- Herd registration, assignment of counts and fixes to corridors, and public weekly corridor flows.
--
-- Herd identity never comes from the map: a herd is registered once (with consent) and gets a
-- code printed on a QR card. Enumerators scan the card in the flow count form; the scan links
-- that count to the herd. Counts without a card stay anonymous.

-- ---------------------------------------------------------------------------
-- Registered herds
-- ---------------------------------------------------------------------------

create table public.herds (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z]{3}-[0-9]{4}$'), -- e.g. KAD-0142, printed on the QR card
  area_id text not null references public.pilot_areas (id),
  consent_id uuid not null references public.consent_records (id),
  species text check (species in ('cattle', 'sheep', 'goats', 'camels', 'other')),
  approx_head_count int check (approx_head_count between 1 and 100000),
  home_locality text,
  registered_at timestamptz not null default now(),
  notes text
);
create index on public.herds (consent_id);

alter table public.herds enable row level security;
create policy "custodians read" on public.herds for select to authenticated
  using ((select public.has_role('hub_coordinator')) or (select public.has_role('telemetry_viewer')));
create policy "coordinators register" on public.herds for insert to authenticated
  with check ((select public.has_role('hub_coordinator')));
create policy "admin manages" on public.herds for all to authenticated
  using ((select public.has_role('admin'))) with check ((select public.has_role('admin')));

-- A flow count may carry the code scanned from a herd's QR card.
alter table public.flow_counts
  add column herd_code text,
  add column herd_id uuid references public.herds (id);
create index on public.flow_counts (herd_id, observed_at) where herd_id is not null;

-- Resolve the scanned code to a herd with active consent; otherwise the count stays anonymous.
create function public.link_flow_count_herd()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  new.herd_code := nullif(upper(trim(new.herd_code)), '');
  select h.id into new.herd_id
  from public.herds h join public.consent_records c on c.id = h.consent_id
  where h.code = new.herd_code and c.withdrawn_at is null;
  return new;
end;
$$;
create trigger flow_counts_link_herd
before insert or update of herd_code on public.flow_counts
for each row execute function public.link_flow_count_herd();
revoke execute on function public.link_flow_count_herd() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Corridor assignment
-- ---------------------------------------------------------------------------

-- Each monitoring point belongs to its nearest corridor, if one lies within 10 km.
create view public.monitoring_point_corridors with (security_invoker = true) as
  select mp.id as monitoring_point_id, nc.corridor_id, nc.dist_m
  from public.monitoring_points mp
  cross join lateral (
    select c.id as corridor_id,
           extensions.st_distance(mp.geom::extensions.geography, c.geom::extensions.geography) as dist_m
    from public.corridors c
    where c.area_id = mp.area_id
    order by c.geom operator(extensions.<->) mp.geom
    limit 1
  ) nc
  where nc.dist_m <= 10000;

-- Public corridors: formal and historical routes only. 'observed' corridors are derived from
-- tracking and stay behind sign-in. Geometry simplified to about 100 m.
create view public.corridors_public as
  select id, area_id, name, status, season, source,
         extensions.st_asgeojson(extensions.st_simplifypreservetopology(geom, 0.001), 5)::jsonb as geojson
  from public.corridors
  where status in ('formal', 'historical')
    and (valid_to is null or valid_to >= current_date);
grant select on public.corridors_public to anon, authenticated;

-- Public, aggregated: weekly head counts per corridor, species and direction (PRD P0-6).
-- Exposes sums and a count of distinct registered herds, never which herds.
create view public.corridor_flow_weekly as
  select mpc.corridor_id, date_trunc('week', fc.observed_at)::date as week, fc.species,
         coalesce(fc.direction, 'unknown') as direction,
         sum(fc.head_count)::bigint as head_count, count(*)::int as submissions,
         count(distinct fc.herd_id)::int as registered_herds
  from public.flow_counts fc
  join public.monitoring_points mp on mp.id = fc.monitoring_point_id
  -- Same nearest-corridor rule as monitoring_point_corridors, inlined so this owner-rights
  -- view does not run the invoker view as anon.
  cross join lateral (
    select c.id as corridor_id, c.status,
           extensions.st_distance(mp.geom::extensions.geography, c.geom::extensions.geography) as dist_m
    from public.corridors c
    where c.area_id = mp.area_id
    order by c.geom operator(extensions.<->) mp.geom
    limit 1
  ) mpc
  where not fc.pending_review and mpc.dist_m <= 10000 and mpc.status in ('formal', 'historical')
  group by 1, 2, 3, 4;
grant select on public.corridor_flow_weekly to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Individual tracks, for telemetry viewers only, every read logged
-- ---------------------------------------------------------------------------

-- Collar fixes and QR-linked counts in one list, each snapped to its nearest corridor and
-- flagged off-corridor beyond p_max_dist_m.
create function public.read_tracks(p_from timestamptz, p_to timestamptz, p_max_dist_m double precision default 5000)
returns table (
  source text, track_key text, at timestamptz, lon double precision, lat double precision,
  corridor_id uuid, corridor_dist_m double precision, off_corridor boolean
)
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.has_role('telemetry_viewer') then
    raise exception 'Not permitted';
  end if;
  insert into public.audit_log (actor, action, target, detail)
  values ((select auth.uid()), 'read_tracks', 'all',
          jsonb_build_object('from', p_from, 'to', p_to));
  return query
    with fixes as (
      select 'collar'::text as source, t.device_id as track_key, t.fixed_at as at, t.geom
      from public.telemetry_positions t
      join public.devices d on d.id = t.device_id
      join public.consent_records c on c.id = d.consent_id
      where t.fixed_at between p_from and p_to and c.withdrawn_at is null
      union all
      select 'qr_scan', h.code, fc.observed_at, mp.geom
      from public.flow_counts fc
      join public.herds h on h.id = fc.herd_id
      join public.consent_records c on c.id = h.consent_id
      join public.monitoring_points mp on mp.id = fc.monitoring_point_id
      where fc.observed_at between p_from and p_to and c.withdrawn_at is null
    )
    select f.source, f.track_key, f.at, extensions.st_x(f.geom), extensions.st_y(f.geom),
           nc.id, nc.dist_m, coalesce(nc.dist_m > p_max_dist_m, true)
    from fixes f
    left join lateral (
      select c.id, extensions.st_distance(f.geom::extensions.geography, c.geom::extensions.geography) as dist_m
      from public.corridors c
      order by c.geom operator(extensions.<->) f.geom
      limit 1
    ) nc on true
    order by f.track_key, f.at;
end;
$$;
revoke execute on function public.read_tracks(timestamptz, timestamptz, double precision) from public, anon;
grant execute on function public.read_tracks(timestamptz, timestamptz, double precision) to authenticated;
