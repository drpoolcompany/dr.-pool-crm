-- Forgot password: staff leave their first name; only the owner can see requests and set passwords.
create table if not exists public.password_reset_requests (
  username     text primary key,
  requested_at timestamptz not null default now(),
  handled_at   timestamptz
);
alter table public.password_reset_requests enable row level security;   -- no policies: functions only
revoke all on public.password_reset_requests from anon, authenticated;

create or replace function public.is_password_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from auth.users u join public.staff s on lower(s.email) = lower(u.email)
                 where u.id = auth.uid() and s.role = 'owner' and s.active);
$$;

-- Anyone on the sign-in page. True when the name is an active staff username.
create or replace function public.request_password_reset(p_username text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v text;
begin
  select s.username into v from public.staff s
   where s.active and s.username = lower(btrim(p_username));
  if v is null then return false; end if;
  insert into public.password_reset_requests (username) values (v)
  on conflict (username) do update set requested_at = now(), handled_at = null;
  return true;
end $$;

create or replace function public.admin_password_list()
returns table (username text, display_name text, requested_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_password_admin() then raise exception 'Only the owner can do this.' using errcode = '42501'; end if;
  return query
    select s.username::text, s.display_name::text, r.requested_at
      from public.staff s
      left join public.password_reset_requests r on r.username = s.username and r.handled_at is null
     where s.active and s.username is not null
     order by r.requested_at desc nulls last, s.username;
end $$;

create or replace function public.admin_set_staff_password(p_username text, p_password text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if not public.is_password_admin() then raise exception 'Only the owner can do this.' using errcode = '42501'; end if;
  if p_password is null or length(p_password) < 6 then raise exception 'Use at least 6 characters.'; end if;
  select u.id into v_id from auth.users u join public.staff s on lower(s.email) = lower(u.email)
   where s.active and s.username = lower(btrim(p_username));
  if v_id is null then raise exception 'No sign-in found for that name.'; end if;
  update auth.users set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf', 10)), updated_at = now()
   where id = v_id;
  if v_id <> auth.uid() then delete from auth.sessions where user_id = v_id; end if;  -- sign out their old sessions
  update public.password_reset_requests set handled_at = now() where username = lower(btrim(p_username));
end $$;

revoke all on function public.is_password_admin(), public.request_password_reset(text),
  public.admin_password_list(), public.admin_set_staff_password(text, text) from public, anon, authenticated;
grant execute on function public.request_password_reset(text) to anon, authenticated;
grant execute on function public.admin_password_list(), public.admin_set_staff_password(text, text) to authenticated;
