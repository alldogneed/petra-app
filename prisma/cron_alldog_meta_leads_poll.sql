-- Every-minute trigger for the AllDog Meta Lead Ads poller (src/lib/alldog/meta-leads/poll.ts).
-- Same mechanism + Vault secret as prisma/cron_alldog_form_wa.sql.
-- Idempotent: re-running replaces the job. The endpoint answers {skipped:"disabled"} while
-- ALLDOG_META_LEADS_POLL_ENABLED is off, so the job may be created before the switch is turned on.
-- Run in production only with Or's go-ahead.

create extension if not exists pg_net;
create extension if not exists pg_cron;

select cron.schedule(
  'petra-alldog-meta-leads-poll',
  '* * * * *',
  $job$
    select net.http_get(
      url := 'https://petra-app.com/api/cron/alldog-meta-leads-poll',
      headers := jsonb_build_object(
        'Authorization',
        'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'petra_cron_secret' limit 1)
      ),
      timeout_milliseconds := 30000
    );
  $job$
);

-- Check:   select jobid, jobname, schedule, active from cron.job where jobname = 'petra-alldog-meta-leads-poll';
-- Remove:  select cron.unschedule('petra-alldog-meta-leads-poll');
