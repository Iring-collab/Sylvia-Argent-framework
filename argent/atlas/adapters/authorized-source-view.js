/**
 * G2: minimal host-provided authorization seam for ATLAS legacy source review.
 *
 * Neither this adapter nor ATLAS owns the permission policy, source roots,
 * source provenance, filesystem/network access, or single-record resolution.
 * authorize and enumerate are trusted host callbacks, never supplied by
 * an untrusted request; the host must authenticate before passing a request.
 * This is an isolated prototype, NOT a DSH or AEGIS production connection.
 */
import { projectLegacySourceViewAsync } from '../core/legacy-source-view.js'

export function createAuthorizedSourceView({ authorize, enumerate }) {
  if (typeof authorize !== 'function' || typeof enumerate !== 'function')
    throw new TypeError('atlas_adapter_requires_host_callbacks')
  return Object.freeze({
    async project(input, { maxRows = 50_000 } = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new TypeError('atlas_adapter_invalid_request')
      // Pass one immutable top-level request snapshot to both trusted hooks.
      // A caller-supplied boolean is never used as an authorization verdict.
      const request = Object.freeze({ ...input })
      const allowed = await authorize(request)
      if (allowed !== true)
        throw new Error('atlas_adapter_access_denied')
      const rows = await enumerate(request)
      // Core owns only the bounded projection, not source access or policy.
      // Bad iterator / budget / invalid record MUST NOT return partial groups.
      const view = await projectLegacySourceViewAsync(rows, { maxRows })
      if (view.invalidRowCount !== 0)
        throw new Error('atlas_adapter_incomplete_source')
      return view
    }
  })
}
