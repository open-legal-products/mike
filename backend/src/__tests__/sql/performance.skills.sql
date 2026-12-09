-- C3: lists and facets reuse one verdict per actor-scoped skill candidate.
begin;
create temporary table skill_actors(uid text,email text);
create temporary table skill_workspaces(workspace text);
create temporary sequence skill_calls minvalue 0 start 0;
do $$
declare actor uuid:=gen_random_uuid(); other_actor uuid:=gen_random_uuid(); admin_id uuid:=gen_random_uuid(); org uuid:=gen_random_uuid(); foreign_org uuid:=gen_random_uuid(); wid uuid;
begin
  insert into auth.users(id,email) values(actor,actor||'@example.test'),(other_actor,other_actor||'@example.test'),(admin_id,admin_id||'@example.test');
  insert into public.organizations(id,name,created_by) values(org,'Visible org',actor),(foreign_org,'Unrelated org',other_actor);
  insert into public.org_members(org_id,user_id,role) values(org,actor,'owner'),(org,other_actor,'member'),(foreign_org,other_actor,'owner');
  -- An admin allowed into private content, and a denial on a public skill.
  insert into public.org_members(org_id,user_id,role,can_access_private_content) values(org,admin_id,'admin',true);
  insert into skill_actors values(admin_id::text,admin_id||'@example.test');
  insert into skill_actors values(actor::text,actor||'@example.test'),(other_actor::text,other_actor||'@example.test'),('invalid',null);
  insert into skill_workspaces values(null),('personal'),(org::text),(foreign_org::text);
  insert into public.skills(user_id,org_id,title,type,visibility) values(actor,null,'Owned','assistant','private'),(other_actor,org,'Public','assistant','organization'),(other_actor,org,'Hidden','assistant','private');
  insert into public.skills(user_id,title,type) values(other_actor,'Direct shared','assistant') returning id into wid;
  insert into public.skill_shares(skill_id,shared_with_email,shared_by_user_id,role) values(wid,actor||'@example.test',other_actor,'viewer');
  insert into public.skills(user_id,title,type) values(other_actor,'Archived shared','assistant') returning id into wid;
  insert into public.skill_shares(skill_id,shared_with_email,shared_by_user_id,role) values(wid,actor||'@example.test',other_actor,'viewer');
  update public.skills set archived_at=now() where id=wid;
  insert into public.skills(user_id,org_id,title,type) values(other_actor,org,'Opened','assistant') returning id into wid;
  perform public.open_org_private_content(org,actor,'skill',wid);
  insert into public.skills(user_id,org_id,title,type) select other_actor,foreign_org,'Unrelated '||n,'assistant' from generate_series(1,1000) n;
  -- S3: the Owner's private skills, one shared with the member by an
  -- override, and an ownerless private skill the Owner inherits.
  insert into public.skills(user_id,org_id,title,type,visibility) select actor,org,'Owner private '||n,'assistant','private' from generate_series(1,200) n;
  insert into public.skills(user_id,org_id,title,type,visibility) values(actor,org,'Overridden','assistant','private') returning id into wid;
  insert into public.skill_org_access_overrides(skill_id,org_id,user_id,role) values(wid,org,other_actor,'viewer');
  insert into public.skills(user_id,org_id,title,type,visibility) values(null,org,'Ownerless','assistant','private');
  perform public.open_org_private_content(org,admin_id,'skill',wid);
  insert into public.skills(user_id,org_id,title,type,visibility) values(actor,org,'Public, denied','assistant','organization') returning id into wid;
  insert into public.skill_org_access_overrides(skill_id,org_id,user_id,role) values(wid,org,other_actor,'deny'),(wid,org,admin_id,'deny');
  perform set_config('mike.test_skill_actor',actor::text,true);
  perform set_config('mike.test_skill_member',other_actor::text,true);
end;
$$;
do $$
declare a record; w record; expected uuid[]; actual uuid[];
begin
  for a in select * from skill_actors loop
    for w in select * from skill_workspaces loop
      select array_agg(id order by id) into expected from public.skills item where public.workspace_matches(w.workspace,item.org_id)
        and public.skill_access_role(item.id,item.user_id,item.org_id,a.uid,a.email) is not null;
      select array_agg(id order by id) into actual from public.get_skills_overview(a.uid,a.email,null,'all',2000,0,null,'created','desc',null,null,null,w.workspace);
      assert actual is not distinct from expected,'skill overview authorization parity';
      select array_agg(id order by id) into actual from public.get_skill_ids_overview(a.uid,a.email,null,'all',null,null,null,null,2000,0,w.workspace);
      assert actual is not distinct from expected,'skill ids parity';
    end loop;
    select array_agg(id order by id) into expected from public.skills item where public.skill_access_role(item.id,item.user_id,item.org_id,a.uid,a.email) is not null;
    select array_agg(id order by id) into actual from public.get_skills_overview(a.uid,a.email,null);
    assert actual is not distinct from expected,'legacy skill list parity';
  end loop;
end;
$$;
alter function public.skill_access_role(uuid,uuid,uuid,text,text) rename to skill_role_oracle;
create function public.skill_access_role(p_skill_id uuid,p_skill_user_id uuid,p_org_id uuid,p_user_id text,p_user_email text)
returns text language plpgsql set search_path=public as $$
begin perform nextval('pg_temp.skill_calls');return public.skill_role_oracle(p_skill_id,p_skill_user_id,p_org_id,p_user_id,p_user_email);end;
$$;
do $$
declare actor text:=current_setting('mike.test_skill_actor'); candidates integer;
begin
  select count(*) into candidates from public.skills w where w.user_id=actor::uuid
    or w.org_id in(select org_id from public.org_members where user_id=actor::uuid)
    or w.id in(select skill_id from public.skill_shares where lower(shared_with_email)=actor||'@example.test');
  perform * from public.get_skills_overview(actor,actor||'@example.test',null);
  assert (select last_value+1=candidates from pg_temp.skill_calls),'one skill verdict per candidate, not three per result or one per platform row';
end;
$$;
-- S3: a plain member is never asked about another member's private skill
-- unless an override, share or opened private item names it. Candidates the
-- ladder rejects can only be denials, archived items or inactive orgs.
do $$
declare actor text:=current_setting('mike.test_skill_member'); calls bigint; visible bigint;
begin
  perform setval('pg_temp.skill_calls',1,false);
  select count(*) into visible from public.get_skills_overview(actor,actor||'@example.test',null);
  select case when is_called then last_value else 0 end into calls from pg_temp.skill_calls;
  assert calls<=visible+3,format('member list evaluated %s verdicts for %s visible skills',calls,visible);
end;
$$;
rollback;
