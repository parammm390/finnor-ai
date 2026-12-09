-- Commit-time wake hints for the existing queue. Polling still owns recovery,
-- delayed retries and claims after a listener disconnects.
CREATE FUNCTION finnor_os.notify_ready_objective_job() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.run_at <= clock_timestamp() THEN
    PERFORM pg_notify('finnor_ready_objective_jobs', '');
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER jobs_ready_objective_hint AFTER INSERT ON finnor_os.jobs
FOR EACH ROW WHEN (NEW.status='queued' AND NEW.type IN (
  'run_objective_iteration','run_workforce_assignment','advance_closing_programme_v1'
)) EXECUTE FUNCTION finnor_os.notify_ready_objective_job();
