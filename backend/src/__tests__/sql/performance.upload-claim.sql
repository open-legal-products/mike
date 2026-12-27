-- claim_upload_processing_job: a user at the per-user running cap does not
-- keep other users' ready upload jobs from being claimed, and one claim
-- reads the ready backlog once rather than counting running jobs per job.
begin;
-- Live rows a statement read from a table, as in performance.jobs.sql.
create function pg_temp.rel_work(rel regclass) returns bigint language sql as $$
  select (pg_stat_get_xact_tuples_returned(rel)+pg_stat_get_xact_tuples_fetched(rel)
    +coalesce((select sum(pg_stat_get_xact_tuples_fetched(indexrelid)) from pg_index where indrelid=rel),0))::bigint;
$$;
-- n upload jobs for one user, in sessions of at most 50 files, the first
-- available at `first` and each later one a millisecond after.
create function pg_temp.add_jobs(owner uuid,n integer,first timestamptz,job_status text default 'queued',
  lease timestamptz default null,tries integer default 0) returns uuid[] language plpgsql as $$
declare session uuid; file uuid; job uuid; ids uuid[]:='{}';
begin
  for i in 0..n-1 loop
    if i%50=0 then
      session:=gen_random_uuid();
      insert into public.upload_sessions(id,user_id,purpose,destination,expected_file_count,expected_total_bytes,status,expires_at)
        values(session,owner,'document_create','{}',least(50,n-i),1,'processing',now()+interval '1 day');
    end if;
    file:=gen_random_uuid();
    insert into public.upload_session_files(id,session_id,resource_id,client_id,filename,file_type,content_type,
        expected_size_bytes,staging_storage_path,sealed_storage_path,status)
      values(file,session,gen_random_uuid(),file::text,'synthetic.pdf','pdf','application/pdf',1,
        'staging/'||file,'sealed/'||file,case when job_status='running' then 'processing' else 'uploaded' end);
    insert into public.upload_processing_jobs(session_id,file_id,user_id,status,attempts,available_at,created_at,locked_at,locked_by)
      values(session,file,owner,job_status,tries,first+i*interval '1 ms',first+i*interval '1 ms',lease,
        case when lease is null then null else 'another-worker' end)
      returning id into job;
    ids:=ids||job;
  end loop;
  return ids;
end;
$$;
create function pg_temp.claim() returns uuid language sql as $$
  select public.claim_upload_processing_job('test-worker',600,2);
$$;
create function pg_temp.live_running(owner uuid) returns integer language sql as $$
  select count(*)::integer from public.upload_processing_jobs
  where user_id=owner and status='running' and locked_at>now()-interval '600 seconds';
$$;

-- A user at the cap with a backlog older than everyone else's.
do $$
declare capped uuid:=gen_random_uuid(); other uuid:=gen_random_uuid(); waiting uuid[]; claimed uuid;
begin
  insert into auth.users(id,email) values(capped,capped||'@example.test'),(other,other||'@example.test');
  perform pg_temp.add_jobs(capped,2,now()-interval '2 hours','running',now(),1);
  perform pg_temp.add_jobs(capped,48,now()-interval '1 hour');
  waiting:=pg_temp.add_jobs(other,1,now()-interval '1 minute');
  claimed:=pg_temp.claim();
  assert claimed=waiting[1],format('claimed %s, expected the other user''s job %s',claimed,waiting[1]);
  assert (select status='running' and attempts=1 and locked_by='test-worker'
    from public.upload_processing_jobs where id=claimed),'the claimed job is leased to the worker';
  assert (select f.status='processing' from public.upload_session_files f
    join public.upload_processing_jobs j on j.file_id=f.id where j.id=claimed),'its file is processing';
  -- The capped user's backlog stays queued: the cap still holds.
  claimed:=pg_temp.claim();
  assert claimed is null,format('claimed %s beyond the cap',claimed);
  assert pg_temp.live_running(capped)=2,'the capped user still has two running jobs';
  delete from auth.users where id in(capped,other);
end;
$$;

-- Below the cap, claims keep their order and their retry rules.
do $$
declare first_user uuid:=gen_random_uuid(); second_user uuid:=gen_random_uuid();
  backlog uuid[]; stale uuid[]; spent uuid[]; later uuid[]; claimed uuid;
begin
  insert into auth.users(id,email) values(first_user,first_user||'@example.test'),(second_user,second_user||'@example.test');
  backlog:=pg_temp.add_jobs(first_user,40,now()-interval '1 hour');
  -- An expired lease is claimable again; a job out of attempts or not yet
  -- available is not.
  stale:=pg_temp.add_jobs(second_user,1,now()-interval '30 minutes','running',now()-interval '20 minutes',1);
  spent:=pg_temp.add_jobs(second_user,1,now()-interval '3 hours','queued',null,3);
  later:=pg_temp.add_jobs(second_user,1,now()+interval '1 hour');
  -- Oldest first while the user is below the cap...
  assert pg_temp.claim()=backlog[1],'the oldest ready job is claimed first';
  assert pg_temp.claim()=backlog[2],'the next oldest while still below the cap';
  -- ...then the next user's work, including a lease that expired.
  claimed:=pg_temp.claim();
  assert claimed=stale[1],format('claimed %s, expected the expired lease %s',claimed,stale[1]);
  assert (select attempts=2 and locked_by='test-worker' from public.upload_processing_jobs where id=claimed),
    'a reclaimed job counts another attempt';
  assert pg_temp.claim() is null,'nothing else is claimable';
  assert (select status='queued' from public.upload_processing_jobs where id=spent[1]),'a job out of attempts stays put';
  assert (select status='queued' from public.upload_processing_jobs where id=later[1]),'a future job waits';
  delete from auth.users where id in(first_user,second_user);
end;
$$;

-- One claim reads the ready backlog once. Counting each ready job's running
-- jobs, as the window once did, reads the running rows again for every job.
do $$
declare capped uuid:=gen_random_uuid(); other uuid:=gen_random_uuid(); waiting uuid[];
  before bigint; reads bigint; claimed uuid;
begin
  insert into auth.users(id,email) values(capped,capped||'@example.test'),(other,other||'@example.test');
  perform pg_temp.add_jobs(capped,2,now()-interval '2 hours','running',now(),1);
  perform pg_temp.add_jobs(capped,2000,now()-interval '1 hour');
  waiting:=pg_temp.add_jobs(other,1,now()-interval '1 minute');
  analyze public.upload_processing_jobs;
  before:=pg_temp.rel_work('public.upload_processing_jobs');
  claimed:=pg_temp.claim();
  reads:=pg_temp.rel_work('public.upload_processing_jobs')-before;
  assert claimed=waiting[1],format('claimed %s, expected %s',claimed,waiting[1]);
  assert reads<2500,format('one claim over a backlog of 2000 read %s job rows',reads);
end;
$$;
rollback;
