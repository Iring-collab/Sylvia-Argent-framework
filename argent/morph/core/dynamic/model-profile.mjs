/** 通用底模补偿策略。由宿主提供已核实的模型标识和本地策略；
 * 不内置任何私人模型配置、校准数值或默认服务商。
 */
export function resolveModelProfile(modelKey, { verified = false, profiles = [] } = {}) {
  if (verified !== true || typeof modelKey !== 'string' || !Array.isArray(profiles)) return null
  const key = modelKey.trim().toLowerCase()
  if (!key || key.length > 120) return null
  for (const profile of profiles) {
    if (!profile || !Array.isArray(profile.modelIds) || typeof profile.id !== 'string') continue
    if (profile.modelIds.some(id => typeof id === 'string' && id.trim().toLowerCase() === key)) return profile
  }
  return null
}
export function modelNudges(profile, signalIds) {
  if (!profile || !Array.isArray(signalIds)) return []
  const result = []
  for (const signal of signalIds) {
    const nudges = profile.nudgesBySignal?.[signal]
    if (Array.isArray(nudges)) result.push(...nudges)
  }
  return result
}

export function modelCue(profile, signalIds) {
  if (!profile || !Array.isArray(signalIds) || signalIds.length === 0) return ''
  if (signalIds.includes('verify') || signalIds.includes('work') || signalIds.includes('urgent')) {
    return profile.cues?.task ?? ''
  }
  if (signalIds.includes('create')) return profile.cues?.creative ?? ''
  if (signalIds.includes('intimate')) return profile.cues?.intimate ?? ''
  return profile.cues?.default ?? ''
}
