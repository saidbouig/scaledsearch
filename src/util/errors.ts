// Format Node fs errors into a single user-friendly line. Strips the stack
// trace and the internal error properties so users see "Permission denied:
// /var/foo" instead of a 20-line Node loader trace.
//
// `context` is a short label for the operation that failed (e.g. "init",
// "create"). Anything we don't recognize falls through to err.message.
export function friendlyFsError(err: any, context: string): string {
  const code = err?.code;
  const path = err?.path;
  const prefix = `${context} failed`;

  switch (code) {
    case 'EACCES':
      return `${prefix}: permission denied${path ? ` (${path})` : ''}.`;
    case 'EPERM':
      return `${prefix}: operation not permitted${path ? ` (${path})` : ''}.`;
    case 'ENOENT':
      return `${prefix}: path not found${path ? ` (${path})` : ''}.`;
    case 'EEXIST':
      return `${prefix}: already exists${path ? ` (${path})` : ''}.`;
    case 'ENOSPC':
      return `${prefix}: no space left on device.`;
    case 'EROFS':
      return `${prefix}: read-only file system${path ? ` (${path})` : ''}.`;
    case 'EISDIR':
      return `${prefix}: expected a file but got a directory${path ? ` (${path})` : ''}.`;
    case 'ENOTDIR':
      return `${prefix}: expected a directory but got a file${path ? ` (${path})` : ''}.`;
    default:
      return `${prefix}: ${err?.message ?? String(err)}`;
  }
}

// HTTP status of a cluster error, whichever adapter threw it: the official
// Elasticsearch client puts it on err.meta.statusCode, the HTTP adapter and
// engine detection set err.statusCode.
function clusterStatusCode(err: any): number | undefined {
  const code = err?.meta?.statusCode ?? err?.statusCode;
  if (typeof code === 'number') return code;
  const m = /Authentication failed \((401|403)\)/.exec(err?.message ?? '');
  return m ? Number(m[1]) : undefined;
}

// True when the cluster answered but refused the credentials (401) or the
// user lacks a privilege (403). Such a cluster is reachable, so commands that
// fall back to offline mode on connection errors must not do so here.
export function isAuthError(err: any): boolean {
  const code = clusterStatusCode(err);
  return code === 401 || code === 403;
}

export function authErrorMessage(err: any, host: string): string {
  const code = clusterStatusCode(err);
  if (code === 401) {
    return `Authentication failed (401) at ${host}: the cluster rejected the credentials. Check connection.auth in .scaledsearch/config.yaml.`;
  }
  const reason = err?.meta?.body?.error?.reason ?? err?.message ?? String(err);
  return `Access denied (403) at ${host}: ${reason}. Check that the configured user has the privileges ScaledSearch needs.`;
}
