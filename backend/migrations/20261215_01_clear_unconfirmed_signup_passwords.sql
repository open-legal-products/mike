-- Migration date: 2026-12-15
-- Sign-up no longer takes a password: the person who opens the mailed link
-- chooses it. Accounts that signed up before that change and never confirmed
-- their address still carry a password picked by whoever registered the
-- address, and Auth keeps it when the address signs up again and is
-- confirmed.
--
-- Remove the password from every email account that has not confirmed its
-- address, and mark it so the app asks for one as soon as the address is
-- confirmed. An account without a stored password cannot be signed in to with
-- one; confirming the address and choosing a password work as for a new
-- sign-up. Confirmed accounts, SSO and anonymous users are not touched.
--
-- Safe to re-run: a second run finds only accounts that are still pending,
-- whose password nobody knows.
do $$
declare
  v_cleared integer;
begin
  -- Deployments whose Auth lives in another database have nothing to clear.
  if to_regclass('auth.users') is null then
    return;
  end if;

  update auth.users
     set encrypted_password = null,
         raw_user_meta_data =
           coalesce(raw_user_meta_data, '{}'::jsonb)
           || jsonb_build_object('password_pending', true)
   where email is not null
     and email_confirmed_at is null
     and phone_confirmed_at is null
     and coalesce(encrypted_password, '') <> ''
     and not coalesce(is_sso_user, false)
     and not coalesce(is_anonymous, false)
     and deleted_at is null;

  get diagnostics v_cleared = row_count;
  raise notice 'cleared the password of % unconfirmed account(s)', v_cleared;
end $$;
