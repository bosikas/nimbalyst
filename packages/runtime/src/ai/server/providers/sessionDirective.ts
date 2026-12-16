import { AISessionsRepository } from '../../../storage/repositories/AISessionsRepository';
import { isGuidanceProfile, type GuidanceProfile } from '../../builtInGuidance';
import { readSessionPolicy, sessionSkillAllowlist } from '../../sessionPolicy';

/** One piece of the per-session text appended to the app guidance. */
export interface SessionDirectivePart {
  source: 'directive' | 'instruction-file' | 'app';
  label: string;
  text: string;
}

export interface SessionDirectiveInput {
  /** `metadata.sessionDirective`. */
  directive?: unknown;
  /** `metadata.instructionSnapshot`. */
  instructionSnapshot?: { path?: string; content?: string } | null;
  provider?: string | null;
  /** `metadata.skillAllowlist`, already normalized. */
  skillAllowlist?: string[];
}

/**
 * The per-session parts in prompt order. Shared by the frozen session selection
 * and the startup prompt preview, so both always describe the same text.
 */
export function composeSessionDirectiveParts(input: SessionDirectiveInput): SessionDirectivePart[] {
  const parts: SessionDirectivePart[] = [];
  const { directive, instructionSnapshot: snapshot, provider, skillAllowlist } = input;
  if (typeof directive === 'string' && directive.trim()) parts.push({ source: 'directive', label: 'Session directive', text: directive });
  if (typeof snapshot?.content === 'string' && snapshot.content.trim()) {
    parts.push({
      source: 'instruction-file',
      label: 'Session instruction file',
      text: `Session instruction file: ${snapshot.path ?? 'selected profile'}\n${snapshot.content}`,
    });
  }
  if (provider?.startsWith('openai-codex') && skillAllowlist) {
    parts.push({ source: 'app', label: 'Allowed skills', text: `Allowed skills for this session: ${skillAllowlist.join(', ') || 'none'}.` });
  }
  return parts;
}

/** The joined directive a provider passes to its prompt builder. */
export function composeSessionDirective(input: SessionDirectiveInput): string | undefined {
  return composeSessionDirectiveParts(input).map((part) => part.text).join('\n\n') || undefined;
}

export interface Selection {
  directive?: string;
  skipDefaultInstructions: boolean;
  codexSourceHome?: string;
  nativeMultiAgent?: boolean;
  readOnly?: boolean;
  startupSkills?: string[];
  /** Built-in guidance profile chosen at creation (`metadata.guidanceProfile`). */
  guidanceProfile?: GuidanceProfile;
  /** MCP server config keys the session may use (`metadata.mcpServerAllowlist`); absent means all. */
  mcpServers?: string[];
  /** Skills listed to the agent (`metadata.skillAllowlist`); absent means the provider default. */
  skillAllowlist?: string[];
  /** The session's summary policy as frozen for the prompt; absent means on. */
  generateSummary?: boolean;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : undefined;
}

/**
 * Reads `metadata.sessionDirective` once per session and freezes it.
 *
 * The directive is part of the system prompt, which providers re-send at the
 * head of the prompt-cache prefix every turn (NIM-1988): a value that changed
 * mid-session would bust the whole cache. The selected file and native default
 * exclusion share that snapshot. A failed read blocks the turn and can retry;
 * silently falling back would load instructions the caller explicitly excluded.
 */
export class FrozenSessionDirectives {
  private readonly frozen = new Map<string, Promise<Selection>>();

  selection(sessionId?: string): Promise<Selection> {
    if (!sessionId) return Promise.resolve({ skipDefaultInstructions: false });
    let directive = this.frozen.get(sessionId);
    if (!directive) {
      directive = Promise.resolve()
        .then(() => AISessionsRepository.get(sessionId))
        .then((session) => {
          const metadata = session?.metadata as Record<string, unknown> | undefined;
          const skillAllowlist = sessionSkillAllowlist(metadata);
          return {
            directive: composeSessionDirective({
              directive: metadata?.sessionDirective,
              instructionSnapshot: metadata?.instructionSnapshot as { path?: string; content?: string } | undefined,
              provider: session?.provider,
              skillAllowlist,
            }),
            skipDefaultInstructions: metadata?.skipDefaultInstructions === true,
            codexSourceHome: typeof metadata?.codexSourceHome === 'string' ? metadata.codexSourceHome : undefined,
            nativeMultiAgent: metadata?.nativeMultiAgent === true,
            readOnly: metadata?.codexPermissions === 'read-only',
            startupSkills: Array.isArray(metadata?.startupSkills) ? metadata.startupSkills.filter((s): s is string => typeof s === 'string') : undefined,
            guidanceProfile: isGuidanceProfile(metadata?.guidanceProfile) ? metadata.guidanceProfile : undefined,
            mcpServers: stringList(metadata?.mcpServerAllowlist),
            skillAllowlist,
            generateSummary: readSessionPolicy(metadata).generateSummary,
          };
        })
        .catch((error) => { this.frozen.delete(sessionId); throw error; });
      this.frozen.set(sessionId, directive);
    }
    return directive;
  }

  async get(sessionId?: string): Promise<string | undefined> {
    return (await this.selection(sessionId)).directive;
  }

  async skipsDefaults(sessionId?: string): Promise<boolean> {
    return (await this.selection(sessionId)).skipDefaultInstructions;
  }
}
