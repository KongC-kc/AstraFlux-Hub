export function firmwareStateMessage(state) {
  const versionLabel = state?.appVersion || '未知';
  if (state?.firmwareRecovery === true) {
    return `设备处于固件恢复模式（固件 ${versionLabel}）。请先用官方网页驱动（nexusgame.cn）刷入对应型号固件，完成后重新连接。`;
  }
  if (state?.authenticationError) return state.authenticationError;
  if (state?.configResponsive === false) {
    return `设备已连接，但不应答配置命令（固件 ${versionLabel}）。请用官方驱动检查或更新固件后重试。`;
  }
  return '';
}

/** 仅按已知固件标志判断恢复模式；协议查询失败本身不能证明设备处于恢复模式。 */
export function classifyFirmwareState({ productId, appVersion = null, runModeVersion, sessionRecovery, authenticationError, configResponsive } = {}) {
  const responsive = !authenticationError && configResponsive !== false;
  let firmwareRecovery = false;
  let reason = '';
  if (sessionRecovery === true) {
    firmwareRecovery = true;
    reason = 'NexusHID 会话检测到固件恢复模式';
  } else if (runModeVersion === 255 || (productId === 27143 && appVersion === '0.0.5.0')) {
    firmwareRecovery = true;
    reason = runModeVersion === 255 ? 'runModeVersion 为 255' : 'NEXUS61X 恢复固件 0.0.5.0';
  } else if (!responsive) {
    firmwareRecovery = null;
    reason = authenticationError || '设备不应答配置命令';
  }
  const state = { firmwareRecovery, configResponsive: responsive, appVersion, reason };
  if (authenticationError) state.authenticationError = authenticationError;
  return { ...state, message: firmwareStateMessage(state) };
}

/** 未连接、尚在探测、恢复固件及无应答设备都不能进入需要配置命令的面板。 */
export function isFirmwareConfigReady(state) {
  return state?.firmwareRecovery === false && state.configResponsive === true;
}
