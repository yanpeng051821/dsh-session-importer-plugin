// Probe documented local stores at startup. Other adapters are opt-in via a custom path.
export const LOCAL_AGENT_IDS = [
  'claude-code',
  'codex',
  'gemini-cli',
  'opencode',
  'workbuddy',
  'codebuddy',
  'kimi-cli',
  'kimi-work',
  'trae',
  'traex',
  'qoder',
  'qwen-code',
  'qwenpaw',
  'zcode',
  'stepcode',
  'qclaw',
  'mimocode',
  'iflow-cli',
  'gongfeng-copilot',
  'opencodereview',
] as const;

const auto = new Set<string>(LOCAL_AGENT_IDS);
export function isLocalAgent(id: string): boolean {
  return auto.has(id);
}
