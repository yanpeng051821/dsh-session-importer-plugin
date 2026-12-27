import { AmpAdapter } from './amp.ts';
import { ClineAdapter } from './cline.ts';
import { ContinueAdapter } from './continue.ts';
import { CopilotCliAdapter } from './copilot-cli.ts';
import { FactoryDroidAdapter } from './factory-droid.ts';
import { IFlowCliAdapter } from './iflow-cli.ts';
import { KiloCodeLegacyAdapter } from './kilo-code-legacy.ts';
import { KimiCliAdapter } from './kimi-cli.ts';
import { KiroCliAdapter } from './kiro-cli.ts';
import { MistralVibeAdapter } from './mistral-vibe.ts';
import { OpenClawAdapter } from './openclaw.ts';
import { PiAgentAdapter } from './pi-agent.ts';
import { QwenCodeAdapter } from './qwen-code.ts';
import { RooCodeAdapter } from './roo-code.ts';
import { VsCodeChatAdapter } from './vscode-chat.ts';

export function fileAgentAdapters() {
  return [new QwenCodeAdapter(), new KimiCliAdapter(), new IFlowCliAdapter(), new KiroCliAdapter(),
    new CopilotCliAdapter(), new PiAgentAdapter(), new OpenClawAdapter(), new AmpAdapter(),
    new FactoryDroidAdapter(), new MistralVibeAdapter(), new ClineAdapter(), new RooCodeAdapter(), new KiloCodeLegacyAdapter(),
    new ContinueAdapter(), new VsCodeChatAdapter()];
}
