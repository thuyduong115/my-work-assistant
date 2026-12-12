export const SUPABASE_SQL = `-- My Work Assistant: chạy 1 lần trong Supabase → SQL Editor
create table if not exists public.items (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id text not null,
  kind text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at bigint not null,
  deleted boolean not null default false,
  server_updated timestamptz not null default now(),
  primary key (user_id, id)
);

create index if not exists items_user_server_updated on public.items (user_id, server_updated);

alter table public.items enable row level security;

drop policy if exists "own rows" on public.items;
create policy "own rows" on public.items
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

create or replace function public.items_touch() returns trigger
language plpgsql as $$
begin
  -- never let an older copy (from a device that was offline) overwrite a newer one
  if tg_op = 'UPDATE' and new.updated_at < old.updated_at then
    return null;
  end if;
  new.server_updated := now();
  return new;
end $$;

drop trigger if exists items_touch on public.items;
create trigger items_touch before insert or update on public.items
  for each row execute function public.items_touch();

-- realtime giữa các thiết bị
do $$ begin
  alter publication supabase_realtime add table public.items;
exception when duplicate_object then null; end $$;

-- lịch sử: giữ mọi phiên bản cũ của các trang Bullet Journal (khôi phục được khi lỡ bị ghi đè)
create table if not exists public.items_history (
  user_id uuid not null,
  id text not null,
  kind text not null,
  data jsonb not null,
  updated_at bigint not null,
  deleted boolean not null default false,
  saved_at timestamptz not null default now()
);
create index if not exists items_history_lookup on public.items_history (user_id, id, saved_at desc);
alter table public.items_history enable row level security;
drop policy if exists "own history" on public.items_history;
create policy "own history" on public.items_history for select using (auth.uid() = user_id);

create or replace function public.items_keep_history() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.items_history (user_id, id, kind, data, updated_at, deleted)
  values (old.user_id, old.id, old.kind, old.data, old.updated_at, old.deleted);
  return null;
end $$;

drop trigger if exists items_keep_history on public.items;
create trigger items_keep_history after update on public.items
  for each row when (old.kind = 'journal' and old.data is distinct from new.data)
  execute function public.items_keep_history();
`
