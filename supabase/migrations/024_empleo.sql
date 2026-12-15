-- 024 · Búsqueda de empleo (vista "Búsqueda de trabajo" del panel)
-- 2026-12-15. Sustituye al antiguo Job Agent de n8n (borrado el mismo día).
-- Lo rellena Claude (skill /empleo) y el propio panel. Solo la API del panel (service role) accede:
-- RLS activado sin políticas = nada visible para anon/authenticated.
--
-- Conexión con el Calendario del panel: cada entrevista con fecha crea/actualiza/borra
-- automáticamente su evento en `events` (tipo 'reunion'), venga del panel o de SQL directo.

create table if not exists public.ja_profile (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique default 'principal',
  cv_text text,
  analysis jsonb,
  preferences jsonb,
  form_answers jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.ja_jobs (
  id uuid primary key default gen_random_uuid(),
  portal text not null default 'directo',
  url text not null default '',
  title text not null default 'Candidatura',
  company text not null,
  location text,
  remote_type text check (remote_type is null or remote_type in ('remoto', 'hibrido', 'presencial', 'desconocido')),
  salary text,
  description text,
  posted_at timestamptz,
  fingerprint text not null unique default ('manual:' || gen_random_uuid()),
  created_at timestamptz not null default now()
);
create index if not exists ja_jobs_company_idx on public.ja_jobs (lower(company));

create table if not exists public.ja_applications (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null unique references public.ja_jobs (id) on delete cascade,
  status text not null default 'enviada' check (status in (
    'por_enviar', 'enviada', 'vista', 'contactado', 'prueba', 'entrevista', 'oferta', 'rechazada', 'descartada')),
  applied_at timestamptz,
  contact text,
  notes text,
  source text not null default 'claude' check (source in ('claude', 'manual', 'n8n')),
  cv_version text,
  cover_letter text,
  score int check (score is null or score between 0 and 100),
  reasons jsonb,
  missing_requirements jsonb,
  red_flags jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ja_applications_status_idx on public.ja_applications (status);

create table if not exists public.ja_interviews (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.ja_applications (id) on delete cascade,
  date timestamptz,
  duration_min int not null default 60 check (duration_min between 5 and 600),
  type text,
  title text,
  location text,
  artifact_url text check (artifact_url is null or artifact_url ~* '^https://'),
  summary text,
  status text not null default 'pendiente' check (status in ('pendiente', 'hecha', 'cancelada')),
  feedback text,
  event_id uuid references public.events (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ja_interviews_application_idx on public.ja_interviews (application_id);
create index if not exists ja_interviews_date_idx on public.ja_interviews (date);

-- updated_at automático
create or replace function public.ja_touch_updated_at()
returns trigger language plpgsql set search_path = public as $$
begin new.updated_at = now(); return new; end;
$$;
drop trigger if exists ja_profile_touch on public.ja_profile;
create trigger ja_profile_touch before update on public.ja_profile for each row execute function public.ja_touch_updated_at();
drop trigger if exists ja_applications_touch on public.ja_applications;
create trigger ja_applications_touch before update on public.ja_applications for each row execute function public.ja_touch_updated_at();
drop trigger if exists ja_interviews_touch on public.ja_interviews;
create trigger ja_interviews_touch before update on public.ja_interviews for each row execute function public.ja_touch_updated_at();

-- Entrevista → evento del Calendario del panel
create or replace function public.ja_sync_interview_event()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_company text;
  v_title text;
  v_desc text;
  v_event uuid;
begin
  if new.date is null then
    if new.event_id is not null then
      delete from public.events where id = new.event_id;
      new.event_id := null;
    end if;
    return new;
  end if;

  select j.company, j.title into v_company, v_title
  from public.ja_applications a join public.ja_jobs j on j.id = a.job_id
  where a.id = new.application_id;

  v_desc := concat_ws(E'\n',
    'Puesto: ' || coalesce(v_title, '—'),
    case when new.type is not null then 'Tipo: ' || new.type end,
    case when new.artifact_url is not null then 'Preparación: ' || new.artifact_url end,
    nullif(new.summary, ''));

  if new.event_id is not null and exists (select 1 from public.events where id = new.event_id) then
    update public.events set
      title = case when new.status = 'cancelada' then 'Cancelada · ' else 'Entrevista · ' end || coalesce(v_company, 'Empresa'),
      description = v_desc,
      start_at = new.date,
      end_at = new.date + make_interval(mins => new.duration_min),
      location = new.location,
      updated_at = now()
    where id = new.event_id;
  else
    insert into public.events (title, description, event_type, start_at, end_at, location)
    values ('Entrevista · ' || coalesce(v_company, 'Empresa'), v_desc, 'reunion',
            new.date, new.date + make_interval(mins => new.duration_min), new.location)
    returning id into v_event;
    new.event_id := v_event;
  end if;
  return new;
end;
$$;

create or replace function public.ja_delete_interview_event()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.event_id is not null then delete from public.events where id = old.event_id; end if;
  return old;
end;
$$;

drop trigger if exists ja_interviews_event_sync on public.ja_interviews;
create trigger ja_interviews_event_sync before insert or update of date, duration_min, type, title, location, artifact_url, summary, status, application_id
  on public.ja_interviews for each row execute function public.ja_sync_interview_event();
drop trigger if exists ja_interviews_event_delete on public.ja_interviews;
create trigger ja_interviews_event_delete after delete on public.ja_interviews
  for each row execute function public.ja_delete_interview_event();

revoke execute on function public.ja_touch_updated_at() from public, anon, authenticated;
revoke execute on function public.ja_sync_interview_event() from public, anon, authenticated;
revoke execute on function public.ja_delete_interview_event() from public, anon, authenticated;

alter table public.ja_profile enable row level security;
alter table public.ja_jobs enable row level security;
alter table public.ja_applications enable row level security;
alter table public.ja_interviews enable row level security;
