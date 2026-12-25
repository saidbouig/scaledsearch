import { describe, it, expect } from 'vitest';
import { friendlyFsError, isAuthError, authErrorMessage } from '../../src/util/errors';

describe('friendlyFsError', () => {
  it('formats EACCES with the path', () => {
    expect(friendlyFsError({ code: 'EACCES', path: '/tmp/x' }, 'init')).toBe(
      'init failed: permission denied (/tmp/x).',
    );
  });

  it('formats EACCES without a path', () => {
    expect(friendlyFsError({ code: 'EACCES' }, 'init')).toBe(
      'init failed: permission denied.',
    );
  });

  it('formats ENOENT with the path', () => {
    expect(friendlyFsError({ code: 'ENOENT', path: '/missing' }, 'create')).toBe(
      'create failed: path not found (/missing).',
    );
  });

  it('formats EEXIST', () => {
    expect(friendlyFsError({ code: 'EEXIST', path: '/x' }, 'init')).toBe(
      'init failed: already exists (/x).',
    );
  });

  it('formats EROFS', () => {
    expect(friendlyFsError({ code: 'EROFS', path: '/cdrom' }, 'init')).toBe(
      'init failed: read-only file system (/cdrom).',
    );
  });

  it('formats ENOSPC without needing a path', () => {
    expect(friendlyFsError({ code: 'ENOSPC' }, 'apply')).toBe(
      'apply failed: no space left on device.',
    );
  });

  it('formats EISDIR and ENOTDIR distinctly', () => {
    expect(friendlyFsError({ code: 'EISDIR', path: '/x' }, 'init')).toBe(
      'init failed: expected a file but got a directory (/x).',
    );
    expect(friendlyFsError({ code: 'ENOTDIR', path: '/x' }, 'init')).toBe(
      'init failed: expected a directory but got a file (/x).',
    );
  });

  it('formats EPERM', () => {
    expect(friendlyFsError({ code: 'EPERM', path: '/x' }, 'init')).toBe(
      'init failed: operation not permitted (/x).',
    );
  });

  it('falls through to err.message for unknown codes', () => {
    expect(friendlyFsError({ code: 'EWEIRD', message: 'something weird' }, 'init')).toBe(
      'init failed: something weird',
    );
  });

  it('handles errors with no message gracefully', () => {
    expect(friendlyFsError({}, 'init')).toBe('init failed: [object Object]');
  });

  it('does not include stack traces or internal error fields', () => {
    const err = {
      code: 'EACCES',
      path: '/x',
      stack: 'Error: at internal...\n  at lots of stuff',
      syscall: 'mkdir',
      errno: -13,
    };
    const out = friendlyFsError(err, 'init');
    expect(out).not.toContain('stack');
    expect(out).not.toContain('syscall');
    expect(out).not.toContain('errno');
    expect(out).not.toContain('mkdir');
  });
});

describe('isAuthError / authErrorMessage', () => {
  it('recognizes 401/403 from the official Elasticsearch client (meta.statusCode)', () => {
    const err = { name: 'ResponseError', meta: { statusCode: 403, body: { error: { reason: 'action [indices:data/read/search] is unauthorized for user [ci]' } } } };
    expect(isAuthError(err)).toBe(true);
    expect(authErrorMessage(err, 'http://es:9200')).toBe(
      'Access denied (403) at http://es:9200: action [indices:data/read/search] is unauthorized for user [ci]. Check that the configured user has the privileges ScaledSearch needs.',
    );
  });

  it('recognizes 401/403 from the HTTP adapter and engine detection (statusCode)', () => {
    const err: any = new Error('Authentication failed (401). Check your credentials in .scaledsearch/config.yaml');
    err.statusCode = 401;
    expect(isAuthError(err)).toBe(true);
    expect(authErrorMessage(err, 'http://es:9200')).toMatch(/^Authentication failed \(401\) at http:\/\/es:9200/);
  });

  it('falls back to the "Authentication failed (40x)" message', () => {
    expect(isAuthError(new Error('Authentication failed (403). Check your auth settings'))).toBe(true);
  });

  it('does not treat connection errors or other HTTP errors as auth errors', () => {
    expect(isAuthError(new Error('ECONNREFUSED'))).toBe(false);
    expect(isAuthError({ code: 'ENOTFOUND' })).toBe(false);
    expect(isAuthError({ statusCode: 404 })).toBe(false);
    expect(isAuthError({ meta: { statusCode: 500 } })).toBe(false);
    expect(isAuthError(undefined)).toBe(false);
  });
});
