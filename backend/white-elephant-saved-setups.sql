create table white_elephant.saved_setups (
  organizer uuid not null references auth.users(id) on delete cascade,
  name text not null check (length(name) between 1 and 80),
  roster jsonb not null,
  primary key (organizer, name)
);
alter table white_elephant.saved_setups enable row level security;
revoke all on white_elephant.saved_setups from public, anon, authenticated;

create function public.we_saved_setups(label text default null, setup jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  title text := trim(label);
  result jsonb;
begin
  if owner_id is null or coalesce(wishlist_private.app_role('game'),'') not in ('owner','editor') then
    raise exception 'Organizer access required' using errcode='42501';
  end if;
  if label is null and setup is null then
    return coalesce((select jsonb_agg(name order by name) from white_elephant.saved_setups
      where organizer=owner_id),'[]'::jsonb);
  end if;
  if title is null or length(title) not between 1 and 80 then
    raise exception 'Enter a setup name of up to 80 characters.';
  end if;
  if setup is null then
    select roster into result from white_elephant.saved_setups where organizer=owner_id and name=title;
    if not found then raise exception 'Saved setup unavailable.'; end if;
    return result;
  end if;
  if jsonb_typeof(setup->'guests') is distinct from 'string'
    or jsonb_typeof(setup->'members') is distinct from 'array'
    or jsonb_typeof(setup->'photos') is distinct from 'array'
    or octet_length(setup::text)>75000000 then
    raise exception 'Invalid setup or photo collection too large.';
  end if;
  insert into white_elephant.saved_setups values(owner_id,title,jsonb_build_object(
    'members',setup->'members','guests',setup->'guests','photos',setup->'photos'))
    on conflict do nothing;
  if not found then raise exception 'That setup name already exists. Choose a new name.'; end if;
  return to_jsonb(title);
end;
$$;
revoke all on function public.we_saved_setups(text,jsonb) from public, anon;
grant execute on function public.we_saved_setups(text,jsonb) to authenticated;
