// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildClaudeCodeSystemPrompt } from '../prompt';
import { buildCompactAgentSystemPrompt } from '../server/providers/compactAgentSystemPrompt';
import type { RenderedGuidanceSection } from '../builtInGuidance';
import { composeSessionDirective, composeSessionDirectiveParts } from '../server/providers/sessionDirective';
import { segmentStartupPrompt, totalStartupPromptChars } from '../startupPromptSections';

function claude(options: Parameters<typeof buildClaudeCodeSystemPrompt>[0], directiveInput = {}) {
  const rendered: RenderedGuidanceSection[] = [];
  const parts = composeSessionDirectiveParts(directiveInput);
  const prompt = buildClaudeCodeSystemPrompt({
    guidanceSettings: {}, guidanceText: {}, ...options,
    sessionDirective: composeSessionDirective(directiveInput),
    onSection: (section) => rendered.push(section),
  });
  return { prompt, sections: segmentStartupPrompt(prompt, rendered, parts) };
}

describe('segmentStartupPrompt', () => {
  it('accounts for every character of the prompt and reassembles it in order', () => {
    const { prompt, sections } = claude(
      { hasSessionNaming: true, worktreePath: '/wt', gitContext: 'Branch: main' },
      { directive: 'Report to the coordinator.', instructionSnapshot: { path: '/ws/ROLE.md', content: 'Review only.' }, provider: 'claude-code' },
    );
    expect(totalStartupPromptChars(sections)).toBe(prompt.length);
    expect(sections.filter((s) => s.enabled).map((s) => s.text).join('')).toBe(prompt);
    const ids = sections.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(['identity', 'worktree', 'repository-context', 'session-metadata', 'frame-1']));
    expect(sections.find((s) => s.source === 'directive')?.text.trim()).toBe('Report to the coordinator.');
    expect(sections.find((s) => s.source === 'instruction-file')?.text).toContain('Session instruction file: /ws/ROLE.md\nReview only.');
    // The closing tag is a fixed frame after the caller's text.
    expect(sections.at(-1)?.text).toContain('</addendum>');
    expect(sections.at(-1)?.label).toBe('Addendum frame (fixed)');
  });

  it('keeps an off section as a zero-size row holding the text it would add', () => {
    const { prompt, sections } = claude({ hasSessionNaming: true, guidanceSettings: { 'visual-communication': false } });
    const visual = sections.find((s) => s.id === 'visual-communication')!;
    expect(visual).toMatchObject({ enabled: false, chars: 0, disabledBySettings: true, guidanceId: 'visual-communication' });
    expect(visual.text).toContain('## Visual Communication');
    expect(prompt).not.toContain('## Visual Communication');
    expect(totalStartupPromptChars(sections)).toBe(prompt.length);
  });

  it('marks profile-disabled and customized sections', () => {
    const { sections } = claude({ hasSessionNaming: true, guidanceProfile: 'worker', guidanceText: { identity: 'Custom identity.' } });
    expect(sections.find((s) => s.id === 'session-metadata')).toMatchObject({ enabled: false, disabledByProfile: true, disabledBySettings: false });
    expect(sections.find((s) => s.id === 'identity')).toMatchObject({ enabled: true, customized: true });
    expect(sections.find((s) => s.id === 'identity')!.text).toContain('Custom identity.');
  });

  it('segments the compact Vibe prompt, including the now-toggleable edit recovery', () => {
    const rendered: RenderedGuidanceSection[] = [];
    const prompt = buildCompactAgentSystemPrompt({
      provider: 'mistral-vibe', hasOutOfBandNaming: true, hasSessionNaming: true,
      guidanceSettings: {}, guidanceText: {}, onSection: (s) => rendered.push(s),
    });
    const sections = segmentStartupPrompt(prompt, rendered);
    expect(totalStartupPromptChars(sections)).toBe(prompt.length);
    expect(sections.find((s) => s.id === 'edit-recovery')?.enabled).toBe(true);
    // Compact variants have no identity text, so there is no identity row to switch.
    expect(sections.some((s) => s.id === 'identity')).toBe(false);
    const off = buildCompactAgentSystemPrompt({
      provider: 'mistral-vibe', hasOutOfBandNaming: true, hasSessionNaming: true,
      guidanceSettings: { 'edit-recovery': false }, guidanceText: {},
    });
    expect(off).not.toContain('## Edit recovery');
  });
});

describe('composeSessionDirectiveParts', () => {
  it('orders directive, instruction file and the Codex skill allowlist like the frozen selection', () => {
    const input = {
      directive: 'Stay read-only.', instructionSnapshot: { path: '/p.md', content: 'Profile.' },
      provider: 'openai-codex', skillAllowlist: ['pr-review'],
    };
    expect(composeSessionDirectiveParts(input).map((p) => p.source)).toEqual(['directive', 'instruction-file', 'app']);
    expect(composeSessionDirective(input)).toBe('Stay read-only.\n\nSession instruction file: /p.md\nProfile.\n\nAllowed skills for this session: pr-review.');
    expect(composeSessionDirective({ provider: 'claude-code', skillAllowlist: ['x'] })).toBeUndefined();
  });
});
