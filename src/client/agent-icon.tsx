import React from 'react';
import {
  Anvil,
  ArrowRightFromLine,
  Blocks,
  Bot,
  BotMessageSquare,
  Braces,
  BrainCircuit,
  Cat,
  Code2,
  CodeXml,
  Eclipse,
  Factory,
  FileJson,
  FileText,
  Flame,
  Gem,
  Layers,
  Leaf,
  MessagesSquare,
  Milestone,
  Network,
  NotebookPen,
  Orbit,
  PanelsTopLeft,
  Pi,
  SearchCode,
  Shell,
  Sparkles,
  SquareTerminal,
  Telescope,
  Terminal,
  Waves,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import aws from './icons/aws-color.svg';
import docker from './icons/docker.svg';
import huggingFace from './icons/huggingface-color.svg';
import iflow from './icons/iflow-cli.png';
import microsoft from './icons/microsoft-color.svg';
import muse from './icons/muse-color.svg';
import openCodeReview from './icons/open-code-review.svg';
import posit from './icons/posit.svg';
import snowflake from './icons/snowflake-color.svg';
import tencent from './icons/tencent-color.svg';
import vercel from './icons/vercel.svg';
import warp from './icons/warp.svg';
import zed from './icons/zedindustries.svg';
import amp from './icons/amp-color.svg';
import antigravity from './icons/antigravity-color.svg';
import chatglm from './icons/chatglm-color.svg';
import claude from './icons/claude-color.svg';
import claudeCode from './icons/claudecode-color.svg';
import cline from './icons/cline.svg';
import codebuddy from './icons/codebuddy-color.svg';
import codex from './icons/codex-color.svg';
import commandCode from './icons/commandcode.svg';
import cursor from './icons/cursor.svg';
import deepseek from './icons/deepseek-color.svg';
import devin from './icons/devin-color.svg';
import doubao from './icons/doubao-color.svg';
import gemini from './icons/gemini-color.svg';
import geminiCli from './icons/geminicli-color.svg';
import copilot from './icons/githubcopilot.svg';
import goose from './icons/goose.svg';
import grok from './icons/grok.svg';
import hermes from './icons/hermesagent.svg';
import junie from './icons/junie-color.svg';
import kilo from './icons/kilocode.svg';
import kimi from './icons/kimi-color.svg';
import kiro from './icons/kiro-color.svg';
import mastra from './icons/mastra.svg';
import mistral from './icons/mistral-color.svg';
import openai from './icons/openai.svg';
import openclaw from './icons/openclaw-color.svg';
import opencode from './icons/opencode.svg';
import openhands from './icons/openhands-color.svg';
import pi from './icons/pi.svg';
import poolside from './icons/poolside-color.svg';
import qoder from './icons/qoder-color.svg';
import qwen from './icons/qwen-color.svg';
import qwenpaw from './icons/qwenpaw-symbol.svg';
import roo from './icons/roocode.svg';
import stepfun from './icons/stepfun-color.svg';
import trae from './icons/trae-color.svg';
import windsurf from './icons/windsurf.svg';
import workbuddy from './icons/workbuddy-color.svg';
import mimo from './icons/xiaomimimo.svg';
import zai from './icons/zai.svg';
import zencoder from './icons/zencoder-color.svg';

declare const __SI_QCLAW_ICON__: string;
const qclaw = (typeof __SI_QCLAW_ICON__ !== 'undefined' && __SI_QCLAW_ICON__) || tencent;

// Bundle known product and family marks. Never fetch a URL from discovery metadata.
const logos = new Map([
  ['claude-code', claudeCode],
  ['claude-ai', claude],
  ['claude-chat', claude],
  ['cowork', claude],
  ['codex', codex],
  ['codex-cloud', codex],
  ['chatgpt', openai],
  ['gemini-cli', geminiCli],
  ['gemini-apps', gemini],
  ['gemini-chat', gemini],
  ['opencode', opencode],
  ['workbuddy', workbuddy],
  ['codebuddy', codebuddy],
  ['deepseek-harness', deepseek],
  ['kimi-cli', kimi],
  ['kimi-work', kimi],
  ['kimi-chat', kimi],
  ['trae', trae],
  ['traex', trae],
  ['doubao-work', doubao],
  ['qoder', qoder],
  ['qwen-code', qwen],
  ['qwen-work', qwen],
  ['qwenpaw', qwenpaw],
  ['stepcode', stepfun],
  ['step-desktop', stepfun],
  ['zcode', zai],
  ['zhipu-chat', chatglm],
  ['mimocode', mimo],
  ['qclaw', qclaw],
  ['iflow-cli', iflow],
  ['gongfeng-copilot', codebuddy],
  ['opencodereview', openCodeReview],
  ['zed', zed],
  ['docker-agent', docker],
  ['amazon-q', aws],
  ['amazon-q-ide', aws],
  ['warp', warp],
  ['cortex', snowflake],
  ['posit-assistant', posit],
  ['positron', posit],
  ['tau', huggingFace],
  ['fx', vercel],
  ['muse', muse],
  ['muse-personal', muse],
  ['vscode-chat', microsoft],
  ['copilot-cli', copilot],
  ['visualstudio-copilot', copilot],
  ['copilot-jetbrains', copilot],
  ['cursor', cursor],
  ['openclaw', openclaw],
  ['windsurf', windsurf],
  ['antigravity', antigravity],
  ['antigravity-cli', antigravity],
  ['kiro-cli', kiro],
  ['kiro-ide', kiro],
  ['kilo-cli', kilo],
  ['kilo-code-legacy', kilo],
  ['grok', grok],
  ['grok-web', grok],
  ['goose', goose],
  ['amp', amp],
  ['mistral-vibe', mistral],
  ['pi', pi],
  ['cline', cline],
  ['roo-code', roo],
  ['commandcode', commandCode],
  ['devin', devin],
  ['hermes', hermes],
  ['junie', junie],
  ['mastracode', mastra],
  ['openhands', openhands],
  ['poolside', poolside],
  ['zencoder', zencoder],
]);

// Unbranded, product-specific pictograms for sources without a distributable mark.
const pictograms = new Map<string, LucideIcon>([
  ['crush', Gem],
  ['aider', NotebookPen],
  ['aider-desk', PanelsTopLeft],
  ['jcode', Braces],
  ['kodu', CodeXml],
  ['openharness', Layers],
  ['nanobot', BotMessageSquare],
  ['shelley', Shell],
  ['codewhale', Waves],
  ['oh-my-pi', Pi],
  ['omo', Network],
  ['gptme', MessagesSquare],
  ['openclaude', Sparkles],
  ['codebuff', Zap],
  ['open-interpreter', SquareTerminal],
  ['forge', Anvil],
  ['reasonix', BrainCircuit],
  ['evener', Eclipse],
  ['icodemate', Code2],
  ['omnigent', Orbit],
  ['piebald', Cat],
  ['prime-agent', Flame],
  ['augure-code', Terminal],
  ['augure-desktop', Telescope],
  ['senpi', Leaf],
  ['auggie', Blocks],
  ['augment-ide', Blocks],
  ['sourcegraph-cody', SearchCode],
  ['plandex', Milestone],
  ['factory-droid', Factory],
  ['continue', ArrowRightFromLine],
  ['custom-jsonl', FileJson],
  ['chat-export', FileText],
]);

export function AgentIcon({ agentId }: { agentId: string }) {
  const logo = logos.get(agentId);
  const Pictogram = pictograms.get(agentId) ?? Bot;
  return (
    <span
      className={'si-agent-icon ' + (logo ? 'si-brand' : 'si-pictogram')}
      data-agent={agentId}
      aria-hidden="true"
    >
      {logo ? <img src={logo} alt="" draggable={false} /> : <Pictogram size={21} strokeWidth={1.7} />}
    </span>
  );
}
