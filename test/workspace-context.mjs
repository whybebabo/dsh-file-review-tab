import { Context } from '@deepseek-ai/cordis'

/** Live 0.4 host services. The test can move the session or revoke a grant between calls. */
export function workspaceContext(options = {}) {
  const ctx = new Context()
  ctx.provide('workingDirectory', { host: () => options.host })
  ctx.provide('sandboxPolicy', {
    resolve: ({ session }) => ({
      mode: options.mode ?? 'workspace-write',
      workspaceRoot: options.primary ?? session.header.cwd,
      additionalWritableRoots: options.extra ?? [],
    }),
  })
  return ctx
}
