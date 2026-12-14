-- Wake the existing claim loop for ready workflow deliveries and observations.
-- The hint carries no business data. Eligibility, claims and retries are durable.
CREATE TRIGGER jobs_ready_workflow_hint AFTER INSERT ON finnor_os.jobs
FOR EACH ROW WHEN (
  NEW.status='queued' AND NEW.workload_class='INTERACTIVE'
  AND NEW.type IN ('run_workflow_step_v2','observe_external_effect')
) EXECUTE FUNCTION finnor_os.notify_ready_objective_job();
