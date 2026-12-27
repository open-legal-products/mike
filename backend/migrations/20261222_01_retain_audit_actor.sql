-- Migration date: 2026-12-22
-- An organization's audit trail must keep naming who acted after that
-- person's account is deleted. The actor columns were foreign keys with
-- ON DELETE SET NULL, so removing the auth user blanked them. Like org_id,
-- they describe history and are deliberately not foreign keys.
alter table public.audit_events drop constraint if exists audit_events_user_id_fkey;
alter table public.org_departure_events drop constraint if exists org_departure_events_actor_id_fkey;

-- A member.departed event named only its actor: whoever removed the member,
-- or the successor when the membership went with a deleted account. Record
-- the departing member too, so the event still says who left. Otherwise
-- unchanged from 20261201_40_member_removal_auth_probe.sql.
create or replace function public.cleanup_removed_org_member_overrides()
returns trigger language plpgsql security definer set search_path = public as $$
declare item record; successor uuid; actor uuid; item_table text; item_title text;
declare snapshot jsonb; active boolean; former_user uuid; needs_reference_fence boolean;
begin
  select deleted_at is null into active from public.organizations where id=old.org_id for update;
  if not found then return old; end if;
  if public.org_is_team(old.org_id) then
    -- The auth row is already gone during an account-deletion cascade.
    select id into former_user from auth.users where id=old.user_id;
    if active then
      successor:=coalesce(nullif(current_setting('mike.departure_successor',true),'')::uuid,
      public.org_default_departure_successor(old.org_id,array[old.user_id]));
      actor:=coalesce(nullif(current_setting('mike.departure_actor',true),'')::uuid,successor);
    end if;
    -- Keep the organization serialization fence (also used by membership
    -- and account deletion). Projects/skills need only affected-root locks.
    -- Grant mutations lock their parent, and grants to the departing member
    -- also lock that membership. Keep the original table/id lock order.
    -- JSON document references do not acquire a document FK lock. A retained
    -- chat/review can therefore hold an uncommitted reference to departing
    -- documents. Only standalone documents (project_id and skill_id null,
    -- archived or not, so an in-flight restore is covered) can be departure
    -- items, so only they need the broad fence over every chat and review.
    -- Project/skill documents follow their root. A document that becomes
    -- standalone while this runs is caught by the re-check after its row lock
    -- below. New document inserts acquire the organization fence, so cannot
    -- appear behind either check.
    select exists(select 1 from public.documents
      where org_id=old.org_id and user_id=old.user_id and project_id is null and skill_id is null)
      into needs_reference_fence;
    perform root.id from public.projects root join (
      select id from public.projects where org_id=old.org_id and user_id=old.user_id
      union select project_id from public.project_org_access_overrides where org_id=old.org_id and user_id=old.user_id and role='owner'
    ) affected on affected.id=root.id
    where root.org_id=old.org_id order by root.id for update of root;
    perform root.id from public.skills root join (
      select id from public.skills where org_id=old.org_id and user_id=old.user_id
      union select skill_id from public.skill_org_access_overrides where org_id=old.org_id and user_id=old.user_id and role='owner'
    ) affected on affected.id=root.id
    where root.org_id=old.org_id order by root.id for update of root;
    if needs_reference_fence then
      perform id from public.chats where org_id=old.org_id order by id for update;
      perform id from public.tabular_reviews where org_id=old.org_id order by id for update;
    else
      perform root.id from public.chats root join (
        select id from public.chats where org_id=old.org_id and user_id=old.user_id
        union select g.chat_id from public.chat_access_grants g join public.user_profiles p on lower(p.email)=g.email
          where p.user_id=old.user_id and g.role='owner'
      ) affected on affected.id=root.id
      where root.org_id=old.org_id order by root.id for update of root;
      perform root.id from public.tabular_reviews root join (
        select id from public.tabular_reviews where org_id=old.org_id and user_id=old.user_id
        union select g.tabular_review_id from public.tabular_review_access_grants g join public.user_profiles p on lower(p.email)=g.email
          where p.user_id=old.user_id and g.role='owner'
      ) affected on affected.id=root.id
      where root.org_id=old.org_id order by root.id for update of root;
    end if;
    perform id from public.documents where org_id=old.org_id and user_id=old.user_id order by id for update;
    -- A move out of a project/skill updates the document row, so any such
    -- move that was in flight at the first check has now committed (or rolled
    -- back) and no new one can start. If it made a document standalone, take
    -- the broad fence now: this rare path locks chats/reviews after documents.
    if not needs_reference_fence and exists(select 1 from public.documents
      where org_id=old.org_id and user_id=old.user_id and project_id is null and skill_id is null) then
      perform id from public.chats where org_id=old.org_id order by id for update;
      perform id from public.tabular_reviews where org_id=old.org_id order by id for update;
    end if;
    -- Deleted organizations cannot transfer work. Archive every departure
    -- item so restoring the organization never exposes ownerless private work.
    select coalesce(jsonb_agg(to_jsonb(i) ||
      case when active then '{}'::jsonb else '{"disposition":"archive"}'::jsonb end),'[]') into snapshot
      from public.org_members_departure_items(old.org_id,array[old.user_id]) i;
    for item in select * from jsonb_to_recordset(snapshot) as x(kind text,item_id uuid,title text,disposition text) loop
      if item.disposition='transfer' then
        if successor is null or successor=old.user_id then
          raise exception 'An organization must keep at least one owner' using errcode='23514';
        end if;
        perform public.assign_org_departure_item(old.org_id,item.kind,item.item_id,successor,actor);
      else
        item_table:=case item.kind when 'project' then 'projects' when 'skill' then 'skills'
          when 'chat' then 'chats' when 'tabular_review' then 'tabular_reviews' else 'documents' end;
        if item.kind='document' then
          select coalesce(v.filename,'Untitled document') into item_title from public.documents d
            left join public.document_versions v on v.id=d.current_version_id where d.id=item.item_id;
        else
          execute format('select coalesce(%I, ''Untitled'') from public.%I where id=$1',
            case when item.kind='project' then 'name' else 'title' end,item_table) into item_title using item.item_id;
        end if;
        insert into public.org_departure_archives(org_id,kind,item_id,former_user_id,title)
          values(old.org_id,item.kind,item.item_id,former_user,item_title) on conflict(kind,item_id) do nothing;
        -- Null creator prevents a re-invited member reclaiming archived work.
        execute format('update public.%I set archived_at=now(),user_id=null where id=$1',item_table) using item.item_id;
        if item.kind='chat' then delete from public.chat_access_grants where chat_id=item.item_id;
        elsif item.kind='tabular_review' then delete from public.tabular_review_access_grants where tabular_review_id=item.item_id;
        end if;
      end if;
      insert into public.org_departure_events(org_id,actor_id,action,detail) values(old.org_id,actor,
        case when item.disposition='transfer' then 'item.transferred' else 'item.archived' end,
        jsonb_build_object('kind',item.kind,'item_id',item.item_id,'assigned_to',case when item.disposition='transfer' then successor end));
    end loop;
    insert into public.org_departure_events(org_id,actor_id,action,detail)
      values(old.org_id,actor,'member.departed',jsonb_strip_nulls(jsonb_build_object('transferred',
        (select count(*) from jsonb_array_elements(snapshot) x where x->>'disposition'='transfer'),
        'archived',(select count(*) from jsonb_array_elements(snapshot) x where x->>'disposition'='archive'),
        -- Who left. The actor is whoever removed them, so without this the
        -- record cannot name the member once their account is deleted
        -- (20261222_01_retain_audit_actor.sql).
        'target_user_id',old.user_id,
        'target_email',lower(coalesce(
          (select nullif(btrim(p.email),'') from public.user_profiles p where p.user_id=old.user_id),
          (select u.email from auth.users u where u.id=old.user_id))))));
  end if;
  if public.org_is_team(old.org_id) then
    update public.projects set user_id=null where org_id=old.org_id and user_id=old.user_id;
    update public.skills set user_id=null where org_id=old.org_id and user_id=old.user_id;
    update public.chats set user_id=null where org_id=old.org_id and user_id=old.user_id;
    update public.tabular_reviews set user_id=null where org_id=old.org_id and user_id=old.user_id;
    update public.documents set user_id=null where org_id=old.org_id and user_id=old.user_id;
  end if;
  delete from public.project_org_access_overrides where org_id=old.org_id and user_id=old.user_id;
  delete from public.skill_org_access_overrides where org_id=old.org_id and user_id=old.user_id;
  delete from public.chat_access_grants g using public.chats c,public.user_profiles p
    where g.chat_id=c.id and c.org_id=old.org_id and p.user_id=old.user_id and g.email=lower(p.email);
  delete from public.tabular_review_access_grants g using public.tabular_reviews r,public.user_profiles p
    where g.tabular_review_id=r.id and r.org_id=old.org_id and p.user_id=old.user_id and g.email=lower(p.email);
  return old;
end;
$$;
