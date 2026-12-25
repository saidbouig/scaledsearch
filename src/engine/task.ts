import { TaskStatus } from './interface';

// Map a GET /_tasks/<id> response (same shape on Elasticsearch 7-9 and
// OpenSearch) onto TaskStatus. While the task runs, counters live under
// task.status. Once it completes, the final BulkByScrollResponse is under
// `response`, and that is where `failures`, `canceled` and `timed_out` are
// reported. A completed task with rejected documents still has
// completed=true and no `error`.
export function parseTaskResponse(result: any): TaskStatus {
  const status = result?.task?.status ?? {};
  const response = result?.response ?? {};
  const failures = Array.isArray(response.failures) ? response.failures : [];

  let canceled: string | undefined = response.canceled ?? status.canceled;
  if (!canceled && result?.task?.cancelled === true) canceled = 'cancelled';

  return {
    completed: result?.completed === true,
    total: response.total ?? status.total,
    created: response.created ?? status.created,
    updated: response.updated ?? status.updated,
    versionConflicts: response.version_conflicts ?? status.version_conflicts,
    failures: failures.length > 0 ? failures : undefined,
    canceled,
    timedOut: response.timed_out === true ? true : undefined,
    error: result?.error,
  };
}
