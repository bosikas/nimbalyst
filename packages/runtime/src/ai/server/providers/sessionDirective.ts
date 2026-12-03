import { AISessionsRepository } from '../../../storage/repositories/AISessionsRepository';
import { isGuidanceProfile, type GuidanceProfile } from '../../builtInGuidance';
import { readSessionPolicy } from '../../sessionPolicy';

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
          const owner = metadata?.sessionOwner as { extensionId?: unknown } | undefined;
          const awm = (metadata?.ownerMetadata as { awm?: { skills?: unknown } } | undefined)?.awm;
          const value = metadata?.sessionDirective;
          const snapshot = metadata?.instructionSnapshot as { path?: string; content?: string } | undefined;
          const parts = [typeof value === 'string' && value.trim() ? value : undefined];
          if (typeof snapshot?.content === 'string' && snapshot.content.trim()) {
            parts.push(`Session instruction file: ${snapshot.path ?? 'selected profile'}\n${snapshot.content}`);
          }
          return {
            directive: parts.filter(Boolean).join('\n\n') || undefined,
            skipDefaultInstructions: metadata?.skipDefaultInstructions === true,
            codexSourceHome: typeof metadata?.codexSourceHome === 'string' ? metadata.codexSourceHome : undefined,
            nativeMultiAgent: metadata?.nativeMultiAgent === true,
            readOnly: metadata?.codexPermissions === 'read-only',
            startupSkills: Array.isArray(metadata?.startupSkills) ? metadata.startupSkills.filter((s): s is string => typeof s === 'string') : undefined,
            guidanceProfile: isGuidanceProfile(metadata?.guidanceProfile) ? metadata.guidanceProfile : undefined,
            mcpServers: stringList(metadata?.mcpServerAllowlist),
            skillAllowlist: stringList(metadata?.skillAllowlist)
              ?? (session?.provider === 'antigravity-acp' && owner?.extensionId === 'com.marius.awm'
                ? stringList(awm?.skills) : undefined),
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
