-- Completed games use the same soft deletion as active games.
create or replace function public.we_delete_completed_game(game uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  if wishlist_private.app_role('game') is null then
    raise exception 'Host access required' using errcode='42501';
  end if;
  update white_elephant.games g
    set state=jsonb_set(g.state,'{phase}','"cancelled"'), revision=g.revision+1,
        pending=null, paused=false, tv_digest=null
    where g.id=game and auth.uid()=any(g.hosts) and g.state->>'phase'='done';
  if not found then
    raise exception 'Completed game unavailable. Refresh the list.' using errcode='PT409';
  end if;
end;
$$;
revoke all on function public.we_delete_completed_game(uuid) from public,anon;
grant execute on function public.we_delete_completed_game(uuid) to authenticated;
