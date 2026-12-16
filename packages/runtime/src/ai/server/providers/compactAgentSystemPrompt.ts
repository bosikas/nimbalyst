import { createGuidanceRenderer, type GuidanceRenderOptions } from '../../builtInGuidance';
import { instructionTemplate } from '../../instructionTemplates';
import { AGENT_ADDENDUM_VERSION, buildCodexMetadataSections } from '../../prompt';
import {
  areTrackerToolsEnabled,
  isInternalMcpServerEnabled,
  resolveTrackersWorkspacePath,
} from '../services/mcpServerConfig';
import type { DocumentContext } from '../types';

export interface CompactAgentSystemPromptOptions extends GuidanceRenderOptions {
  provider?: 'openai-codex' | 'openai-codex-acp' | 'mistral-vibe' | 'antigravity-acp';
  documentContext?: DocumentContext;
  sessionDirective?: string;
  hasOutOfBandNaming: boolean;
  generateSummary?: boolean;
  hasSessionNaming?: boolean;
  startupSkills?: string[];
}

/** App guidance shared by native agents with their own repository and skill loading. */
export function buildCompactAgentSystemPrompt(options: CompactAgentSystemPromptOptions): string {
  const guidance = createGuidanceRenderer(options);
  const { documentContext, sessionDirective, startupSkills } = options;
  const isVibe = options.provider === 'mistral-vibe';
  const isAntigravity = options.provider === 'antigravity-acp';
  const sections = [
    guidance('identity', instructionTemplate('codex.identity')),
    guidance('interactive-input', instructionTemplate('codex.interactive-input', [
      instructionTemplate(isVibe || isAntigravity ? 'vibe.interactive-input-continuation' : 'codex.interactive-input-continuation'),
    ])),
    guidance('visual-communication', instructionTemplate('codex.visual-communication')),
    guidance('file-references', instructionTemplate('agent-addendum.file-references')),
    guidance('context-discovery', instructionTemplate('compact.context-discovery', [
      instructionTemplate('agent-addendum.context-discovery', ['Available delegation', 'delegation']),
      instructionTemplate(isVibe ? 'vibe.context-discovery' : isAntigravity ? 'antigravity.context-discovery' : 'codex.context-discovery'),
    ])),
    guidance('git-commits', instructionTemplate('codex.git-commits')),
  ];

  if (isVibe) sections.push(guidance('edit-recovery', instructionTemplate('vibe.edit-recovery')));

  if (startupSkills) {
    if (isVibe) {
      if (startupSkills.length) sections.push(`Review skills: ${startupSkills.join(', ')}. Use skill.read to load them.`);
    } else if (isAntigravity) {
      if (startupSkills.length) sections.push(`Load and follow these review skills: ${startupSkills.join(', ')}.`);
    } else {
      const skills = startupSkills.length ? 'Review skills: ' + startupSkills.join(', ') + '. ' : '';
      sections.push(skills + 'Use search_codex_skills on nimbalyst-host to find other skills when needed.');
    }
  }
  if (areTrackerToolsEnabled(resolveTrackersWorkspacePath(documentContext))) {
    sections.push(guidance('trackers', instructionTemplate('codex.trackers')));
  }
  if (documentContext?.worktreePath) {
    sections.push(guidance('worktree', instructionTemplate('codex.worktree', [documentContext.worktreePath])));
  }
  if (options.hasSessionNaming ?? isInternalMcpServerEnabled()) {
    sections.push(...buildCodexMetadataSections(
      guidance, options.hasOutOfBandNaming, options.generateSummary, isVibe ? 'vibe.session-name' : 'codex.session-name',
    ));
  }
  const voiceContext = documentContext as DocumentContext & {
    isVoiceMode?: boolean;
    voiceModeCodingAgentPrompt?: { prepend?: string; append?: string };
  };
  if (voiceContext?.isVoiceMode) {
    const voice = voiceContext.voiceModeCodingAgentPrompt;
    if (voice?.prepend) sections.push(voice.prepend);
    sections.push(guidance('voice-mode', instructionTemplate('codex.voice-mode')));
    if (voice?.append) sections.push(voice.append);
  }
  if (sessionDirective?.trim()) sections.push(sessionDirective.trim());
  const body = sections.filter(Boolean).join('\n\n');
  return body ? instructionTemplate(isVibe ? 'vibe.addendum' : 'codex.addendum', [`Nimbalyst addendum version ${AGENT_ADDENDUM_VERSION}\n\n${body}`]) : '';
}
