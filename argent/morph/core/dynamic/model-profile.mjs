/** No deployment-specific model calibration is shipped. Install a host-verified
 * profile in your local integration if needed. Unknown routes remain neutral. */
export function resolveModelProfile(modelKey, {verified = false} = {}) { return null }
export function modelNudges(profile, signalIds) { return [] }
export function modelCue(profile, signalIds) { return '' }
