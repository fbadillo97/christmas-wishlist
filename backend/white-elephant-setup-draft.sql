create table white_elephant.setup_drafts (
  organizer uuid primary key references auth.users(id) on delete cascade,
  revision uuid not null default gen_random_uuid(),
  draft jsonb not null
);
alter table white_elephant.setup_drafts enable row level security;
revoke all on white_elephant.setup_drafts from public,anon,authenticated;

create function public.we_setup_draft(expected uuid default null, draft jsonb default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare version uuid;
begin
  if coalesce(wishlist_private.app_role('game'),'') not in ('owner','editor') then
    raise exception 'Organizer access required' using errcode='42501';
  end if;
  if draft is null then
    return (select jsonb_build_object('revision',d.revision,'draft',d.draft)
      from white_elephant.setup_drafts d where d.organizer=auth.uid());
  end if;
  if jsonb_typeof(draft->'guests') is distinct from 'string'
    or jsonb_typeof(draft->'members') is distinct from 'array'
    or jsonb_typeof(draft->'cohosts') is distinct from 'array'
    or jsonb_typeof(draft->'photos') is distinct from 'array'
    or octet_length(draft::text)>75000000 then
    raise exception 'Invalid game setup';
  end if;
  if expected is null then
    insert into white_elephant.setup_drafts(organizer,draft) values(auth.uid(),draft)
      on conflict do nothing returning revision into version;
  else
    update white_elephant.setup_drafts d set draft=we_setup_draft.draft,revision=gen_random_uuid()
      where d.organizer=auth.uid() and d.revision=expected returning d.revision into version;
  end if;
  if version is null then raise exception 'Saved setup changed. Reload before saving again.' using errcode='PT409'; end if;
  return jsonb_build_object('revision',version);
end;
$$;

create function public.we_start_drafted_game(request_id uuid,names text[],cohosts uuid[],expected uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if coalesce(wishlist_private.app_role('game'),'') not in ('owner','editor') then
    raise exception 'Organizer access required' using errcode='42501';
  end if;
  if not exists(select 1 from white_elephant.games g where g.created_by=auth.uid() and g.start_request=request_id) then
    delete from white_elephant.setup_drafts d where d.organizer=auth.uid() and d.revision=expected;
    if not found and not exists(select 1 from white_elephant.games g where g.created_by=auth.uid() and g.start_request=request_id) then
      raise exception 'Saved setup changed. Reload before starting.' using errcode='PT409';
    end if;
  end if;
  return public.we_start_game(request_id,names,cohosts);
end;
$$;
revoke all on function public.we_setup_draft(uuid,jsonb),public.we_start_drafted_game(uuid,text[],uuid[],uuid) from public,anon;
grant execute on function public.we_setup_draft(uuid,jsonb),public.we_start_drafted_game(uuid,text[],uuid[],uuid) to authenticated;
