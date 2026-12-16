import { BUILT_IN_GUIDANCE, type BuiltInGuidanceId, type RenderedGuidanceSection } from './builtInGuidance';
import type { SessionDirectivePart } from './server/providers/sessionDirective';

export type StartupPromptSectionSource = 'app' | 'instruction-file' | 'directive' | 'provider';

export interface StartupPromptSection {
  id: string;
  label: string;
  /** Characters this section adds to the prompt. 0 when off, and for provider rows (not sent by the app). */
  chars: number;
  /** The text as sent. For an off section, the text it would add; for a provider row, an explanation. */
  text: string;
  source: StartupPromptSectionSource;
  /** False when the section is off for this session. */
  enabled: boolean;
  /** The Settings guidance section that controls this row; absent for fixed and caller rows. */
  guidanceId?: BuiltInGuidanceId;
  /** Off in Settings (as opposed to off for the session's guidance profile). */
  disabledBySettings?: boolean;
  /** Off for the session's guidance profile. */
  disabledByProfile?: boolean;
  /** A custom Markdown replacement is in effect. */
  customized?: boolean;
}

export interface StartupPromptPreview {
  provider: string;
  sections: StartupPromptSection[];
  /** Characters the app sends: the sum of `chars`. Provider-loaded text is not counted. */
  totalChars: number;
  notes: string[];
}

const titles = new Map<string, string>(BUILT_IN_GUIDANCE.map(({ id, title }) => [id, title]));

/**
 * Splits a built prompt into the sections that produced it.
 *
 * `rendered` comes from the builder's `onSection` hook, in call order, and
 * `directiveParts` from `composeSessionDirectiveParts`. Text between known
 * sections is the fixed addendum frame. Whitespace-only gaps join the next
 * section, so the `chars` of the sent sections always add up to `prompt.length`.
 */
export function segmentStartupPrompt(
  prompt: string,
  rendered: readonly RenderedGuidanceSection[],
  directiveParts: readonly SessionDirectivePart[] = [],
): StartupPromptSection[] {
  type Piece = { section: StartupPromptSection; needle?: string };
  // A variant with no default text (Codex identity) is not part of that prompt at all.
  const applicable = rendered.filter((entry) => entry.text || entry.defaultText.trim());
  const pieces: Piece[] = applicable.map((entry) => ({
    section: {
      id: entry.id,
      label: titles.get(entry.id) ?? entry.id,
      chars: 0,
      text: entry.text || entry.defaultText,
      source: 'app',
      enabled: !!entry.text,
      guidanceId: entry.id,
      disabledBySettings: entry.disabledBySettings,
      disabledByProfile: entry.disabledByProfile,
      customized: entry.customized,
    },
    needle: entry.text || undefined,
  }));
  directiveParts.forEach((part, index) => {
    pieces.push({
      section: { id: `${part.source}-${index}`, label: part.label, chars: 0, text: part.text, source: part.source, enabled: true },
      needle: part.text.trim(),
    });
  });

  const sections: StartupPromptSection[] = [];
  let cursor = 0;
  let pending = '';
  let frames = 0;
  const pushSent = (section: StartupPromptSection, text: string) => {
    const full = pending + text;
    pending = '';
    sections.push({ ...section, text: full, chars: full.length });
  };
  const pushGap = (gap: string) => {
    if (!gap) return;
    if (!gap.trim()) { pending += gap; return; }
    frames += 1;
    pushSent({ id: `frame-${frames}`, label: 'Addendum frame (fixed)', chars: 0, text: '', source: 'app', enabled: true }, gap);
  };
  for (const { section, needle } of pieces) {
    if (!needle) { sections.push(section); continue; }
    const index = prompt.indexOf(needle, cursor);
    if (index < 0) { sections.push({ ...section, enabled: false }); continue; }
    pushGap(prompt.slice(cursor, index));
    pushSent(section, needle);
    cursor = index + needle.length;
  }
  const tail = prompt.slice(cursor);
  if (tail.trim()) pushGap(tail);
  else if (tail || pending) {
    // Trailing whitespace belongs to the last sent section.
    const last = [...sections].reverse().find((section) => section.chars > 0);
    if (last) { last.text += pending + tail; last.chars = last.text.length; }
    pending = '';
  }
  return sections;
}

export function totalStartupPromptChars(sections: readonly StartupPromptSection[]): number {
  return sections.reduce((sum, section) => sum + section.chars, 0);
}
