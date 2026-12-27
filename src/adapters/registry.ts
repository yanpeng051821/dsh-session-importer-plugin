import { officeExportAdapters } from './office-export.ts';
import type { DetectResult, ProviderAdapter } from '../ir/types.ts';
import { ClaudeCodeAdapter } from './claude-code.ts';
import { ClaudeAiExportAdapter } from './claude-ai-export.ts';
import { CodexAdapter } from './codex.ts';
import { CodeBuddyAdapter } from './codebuddy.ts';
import { GeminiCliAdapter } from './gemini-cli.ts';
import { GeminiAppsAdapter } from './gemini-apps.ts';
import { CustomJsonlAdapter } from './custom-jsonl.ts';
import { GitHubRepoAdapter } from './github-relay.ts';
import { OpenCodeAdapter } from './opencode.ts';
import { CursorAdapter } from './cursor.ts';
import { fileAgentAdapters } from './file-agents.ts';
import { WorkBuddyAdapter } from './workbuddy.ts';
import { GongfengCopilotAdapter } from './gongfeng-copilot.ts';
import { KiloCliAdapter } from './kilo-cli.ts';
import { GooseAdapter } from './goose.ts';
import { CrushAdapter } from './crush.ts';
import { ZedAdapter } from './zed.ts';
import { HermesAdapter } from './hermes.ts';
import { AiderAdapter } from './aider.ts';
import { AiderDeskAdapter } from './aider-desk.ts';
import { JcodeAdapter } from './jcode.ts';
import { KoduAdapter } from './kodu.ts';
import { OpenHarnessAdapter } from './openharness.ts';
import { NanobotAdapter } from './nanobot.ts';
import { DockerAgentAdapter } from './docker-agent.ts';
import { GrokAdapter } from './grok.ts';
import { GrokWebAdapter } from './grok-web.ts';
import { AmazonQAdapter } from './amazon-q.ts';
import { AmazonQIdeAdapter } from './amazon-q-ide.ts';
import { JunieAdapter } from './junie.ts';
import { TraeAdapter } from './trae.ts';
import { TraeXAdapter } from './traex.ts';
import { WindsurfAdapter } from './windsurf.ts';
import { QoderAdapter } from './qoder.ts';
import { OpenHandsAdapter } from './openhands.ts';
import { MiMoCodeAdapter } from './mimocode.ts';
import { QwenPawAdapter } from './qwenpaw.ts';
import { ShelleyAdapter } from './shelley.ts';
import { StepCodeAdapter } from './stepcode.ts';
import { CodewhaleAdapter } from './codewhale.ts';
import { OhMyPiAdapter } from './oh-my-pi.ts';
import { CommandCodeAdapter } from './command-code.ts';
import { OmoAdapter } from './omo.ts';
import { GptmeAdapter } from './gptme.ts';
import { WarpAdapter } from './warp.ts';
import { OpenClaudeAdapter } from './openclaude.ts';
import { AntigravityCliAdapter } from './antigravity-cli.ts';
import { AntigravityIdeAdapter } from './antigravity-ide.ts';
import { DevinAdapter } from './devin.ts';
import { CodebuffAdapter } from './codebuff.ts';
import { OpenInterpreterAdapter } from './open-interpreter.ts';
import { ForgeAdapter } from './forge.ts';
import { ReasonixAdapter } from './reasonix.ts';
import { ZCodeAdapter } from './zcode.ts';
import { EvenerAdapter } from './evener.ts';
import { KiroIdeAdapter } from './kiro-ide.ts';
import { KimiWorkAdapter } from './kimi-work.ts';
import { CortexAdapter } from './cortex.ts';
import { IcodeMateAdapter } from './icodemate.ts';
import { ZencoderAdapter } from './zencoder.ts';
import { PositAssistantAdapter } from './posit-assistant.ts';
import { PositronAdapter } from './positron.ts';
import { PoolsideAdapter } from './poolside.ts';
import { OmnigentAdapter } from './omnigent.ts';
import { PiebaldAdapter } from './piebald.ts';
import { TauAdapter } from './tau.ts';
import { PrimeAgentAdapter } from './prime-agent.ts';
import { FxAdapter } from './fx.ts';
import { AugureCodeAdapter } from './augure-code.ts';
import { QClawAdapter } from './qclaw.ts';
import { CoworkAdapter } from './cowork.ts';
import { AugureDesktopAdapter } from './augure-desktop.ts';
import { VisualStudioCopilotAdapter } from './visualstudio-copilot.ts';
import { JetBrainsCopilotAdapter } from './copilot-jetbrains.ts';
import { OpenCodeReviewAdapter } from './opencodereview.ts';
import { MuseCodeAdapter } from './muse.ts';
import { MusePersonalAdapter } from './muse-personal.ts';
import { DeepSeekHarnessAdapter } from './deepseek-harness.ts';
import { CodexCloudAdapter } from './codex-cloud.ts';
import { ChatGptExportAdapter } from './chatgpt-export.ts';
import { MastraCodeAdapter } from './mastracode.ts';
import { SenpiAdapter } from './senpi.ts';
import { AuggieAdapter } from './auggie.ts';
import { AugmentIdeAdapter } from './augment-ide.ts';
import { SourcegraphCodyAdapter } from './sourcegraph-cody.ts';
import { PlandexAdapter } from './plandex.ts';
import { LOCAL_AGENT_IDS } from './local-agent-ids.ts';

export class AdapterRegistry {
  private readonly adapters = new Map<string, ProviderAdapter>();

  constructor(adapters?: readonly ProviderAdapter[]) {
    const defaults: ProviderAdapter[] = [
      new ClaudeCodeAdapter(),
      new ClaudeAiExportAdapter(),
      new CodexAdapter(),
      new CodexCloudAdapter(),
      new ChatGptExportAdapter(),
      new CodeBuddyAdapter(),
      new WorkBuddyAdapter(),
      new GeminiCliAdapter(),
      new GeminiAppsAdapter(),
      new CursorAdapter(),
      new GongfengCopilotAdapter(),
      new OpenCodeAdapter(),
      new KiloCliAdapter(),
      new GooseAdapter(),
      new CrushAdapter(),
      new ZedAdapter(),
      new HermesAdapter(),
      new AiderAdapter(),
      new AiderDeskAdapter(),
      new JcodeAdapter(),
      new KoduAdapter(),
      new OpenHarnessAdapter(),
      new NanobotAdapter(),
      new DockerAgentAdapter(),
      new GrokAdapter(),
      new GrokWebAdapter(),
      new AmazonQAdapter(),
      new AmazonQIdeAdapter(),
      new JunieAdapter(),
      new TraeAdapter(),
      new TraeXAdapter(),
      new WindsurfAdapter(),
      new QoderAdapter(),
      new OpenHandsAdapter(),
      new MiMoCodeAdapter(),
      new QwenPawAdapter(),
      new ShelleyAdapter(),
      new StepCodeAdapter(),
      new CodewhaleAdapter(),
      new OhMyPiAdapter(),
      new CommandCodeAdapter(),
      new OmoAdapter(),
      new GptmeAdapter(),
      new WarpAdapter(),
      new OpenClaudeAdapter(),
      new AntigravityCliAdapter(),
      new AntigravityIdeAdapter(),
      new DevinAdapter(),
      new CodebuffAdapter(),
      new OpenInterpreterAdapter(),
      new ForgeAdapter(),
      new ReasonixAdapter(),
      new ZCodeAdapter(),
      new EvenerAdapter(),
      new KiroIdeAdapter(),
      new KimiWorkAdapter(),
      new CortexAdapter(),
      new IcodeMateAdapter(),
      new ZencoderAdapter(),
      new PositAssistantAdapter(),
      new PositronAdapter(),
      new PoolsideAdapter(),
      new OmnigentAdapter(),
      new PiebaldAdapter(),
      new TauAdapter(),
      new PrimeAgentAdapter(),
      new FxAdapter(),
      new AugureCodeAdapter(),
      new QClawAdapter(),
      new CoworkAdapter(),
      new AugureDesktopAdapter(),
      new VisualStudioCopilotAdapter(),
      new JetBrainsCopilotAdapter(),
      new OpenCodeReviewAdapter(),
      new MuseCodeAdapter(),
      new MusePersonalAdapter(),
      new DeepSeekHarnessAdapter(),
      new MastraCodeAdapter(),
      new SenpiAdapter(),
      new AuggieAdapter(),
      new AugmentIdeAdapter(),
      new SourcegraphCodyAdapter(),
      new PlandexAdapter(),
      ...fileAgentAdapters(),
      ...officeExportAdapters(),
      new CustomJsonlAdapter(),
      new GitHubRepoAdapter(),
    ];
    for (const adapter of adapters ?? defaults) {
      this.register(adapter);
    }
  }

  register(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(agentId: string): ProviderAdapter | undefined {
    return this.adapters.get(agentId);
  }

  list(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }

  listLocal(roots: Record<string, string[]> = {}): ProviderAdapter[] {
    const registered = new Map(this.list().map(adapter => [adapter.id, adapter]));
    const enabled = new Set<string>(LOCAL_AGENT_IDS);
    for (const [id, paths] of Object.entries(roots)) {
      if (paths.length && id !== 'github-relay') enabled.add(id);
    }
    return [...enabled].flatMap(id => {
      const adapter = registered.get(id);
      return adapter ? [adapter] : [];
    });
  }

  async detectAll(
    customRootsByAgent: Record<string, string[]> = {},
    includeWorkspaceCounts = true,
  ): Promise<DetectResult[]> {
    const adapters = this.list();
    return Promise.all(
      adapters.map(async (adapter) => {
        const overrides = customRootsByAgent[adapter.id] ?? [];
        let result: DetectResult;
        try { result = { ...await adapter.detect(overrides), compatibility: adapter.compatibility ?? 'structured', formatNote: adapter.formatNote }; }
        catch (error) { return { agentId: adapter.id, displayName: adapter.displayName, vendor: adapter.vendor, storageKind: adapter.storageKind, detected: false, roots: [], warning: error instanceof Error ? error.message : 'Detection failed' }; }
        if (!includeWorkspaceCounts || !result.detected) {
          return { ...result, workspaceCount: 0 };
        }
        try {
          const workspaces = await adapter.listWorkspaces(result.roots);
          return { ...result, workspaceCount: workspaces.length, sessionCount: workspaces.reduce((n, w) => n + w.sessionCount, 0) };
        } catch (error) {
          return { ...result, workspaceCount: 0, warning: error instanceof Error ? error.message : 'Unsupported storage format' };
        }
      }),
    );
  }
}
