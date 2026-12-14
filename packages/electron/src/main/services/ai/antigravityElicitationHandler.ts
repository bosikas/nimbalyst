import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { isAwmWorker } from '../../mcp/tools/awmQuestions';
import { randomUUID } from 'node:crypto';
import type { AcpFormElicitationHandler } from '@nimbalyst/runtime/ai/server/protocols/GrokACPProtocol';
import type {
  RequestUserInputField,
} from '@nimbalyst/runtime/ai/server/providers/shared/requestUserInputTypes';
import { handleRequestUserInput } from '../../mcp/tools/interactiveToolHandlers';
import {
  persistInteractivePromptToolResult,
  persistInteractivePromptToolUse,
} from '../../mcp/tools/interactivePromptTranscript';

type FormRequest = Parameters<AcpFormElicitationHandler>[0];
type FormResponse = Awaited<ReturnType<AcpFormElicitationHandler>>;
type Property = NonNullable<FormRequest['requestedSchema']['properties']>[string];
type Value = string | number | boolean | string[];
type PromptResult = { cancelled?: boolean; answers?: Record<string, unknown> };
type PromptContext = Parameters<AcpFormElicitationHandler>[1];
const TOOL_NAME = 'PromptForUserInput';

function fieldFor(id: string, property: Property, required: boolean): RequestUserInputField | undefined {
  const base = {
    id, label: property.title || id,
    description: [property.description, required ? 'Required.' : undefined].filter(Boolean).join(' ') || undefined,
  };
  if (property.type === 'array') {
    const items = 'anyOf' in property.items
      ? property.items.anyOf.map((item) => ({ id: item.const, title: item.title }))
      : property.items.enum.map((value) => ({ id: value, title: value }));
    if (!items.length) return undefined;
    return {
      ...base, type: 'multiSelect',
      items: items.map((item) => ({ ...item, defaultChecked: property.default?.includes(item.id) })),
      minSelected: property.minItems ?? undefined,
      maxSelected: property.maxItems ?? undefined,
    };
  }
  const options = property.type === 'boolean' ? [
    { id: 'true', label: 'Yes' }, { id: 'false', label: 'No' },
  ] : property.type === 'string' ? (
    property.oneOf?.map((item) => ({ id: item.const, label: item.title }))
      ?? property.enum?.map((value) => ({ id: value, label: value }))
  ) : undefined;
  if (options) return options.length ? { ...base, type: 'singleSelect', options } : undefined;
  if (property.type === 'string' && (property.format || property.pattern)) return undefined;
  return {
    ...base, type: 'editText', format: 'plain',
    initialText: property.default == null ? '' : String(property.default),
  };
}

function readValue(property: Property, field: RequestUserInputField, answer: unknown): Value | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const value = answer as Record<string, unknown>;
  if (value.type !== field.type) return undefined;
  if (field.type === 'singleSelect' && typeof value.selectedId === 'string') {
    if (!field.options.some(({ id }) => id === value.selectedId)) return undefined;
    return property.type === 'boolean' ? value.selectedId === 'true' : value.selectedId;
  }
  if (field.type === 'multiSelect' && Array.isArray(value.selectedIds)) {
    const selection = value.selectedIds;
    if (selection.length < (field.minSelected ?? 0) || selection.length > (field.maxSelected ?? field.items.length)
      || selection.length !== new Set(selection).size || !selection.every((id) => field.items.some((item) => item.id === id))) {
      return undefined;
    }
    return selection;
  }
  if (field.type !== 'editText' || typeof value.text !== 'string') return undefined;
  if (property.type === 'string') {
    const length = Array.from(value.text).length;
    return length >= (property.minLength ?? 0) && length <= (property.maxLength ?? Infinity)
      ? value.text : undefined;
  }
  if ((property.type === 'number' || property.type === 'integer') && value.text.trim()) {
    const number = Number(value.text);
    if (Number.isFinite(number) && (property.type !== 'integer' || Number.isInteger(number))
      && number >= (property.minimum ?? -Infinity) && number <= (property.maximum ?? Infinity)) return number;
  }
  return undefined;
}

export function prepareAntigravityElicitation(request: FormRequest) {
  const properties = request.requestedSchema.properties ?? {};
  const required = new Set(request.requestedSchema.required ?? []);
  const fields: RequestUserInputField[] = [];
  for (const [id, property] of Object.entries(properties)) {
    const field = fieldFor(id, property, required.has(id));
    if (!field) return undefined;
    fields.push(field);
  }
  if (fields.length === 0) {
    fields.push({ id: 'confirm', type: 'confirm', label: request.message });
    return {
      fields,
      respond: (answers: Record<string, unknown>): FormResponse =>
        (answers.confirm as { value?: boolean } | undefined)?.value === true
          ? { action: 'accept', content: {} } : { action: 'decline' },
    };
  }
  fields[0] = { ...fields[0], description: [request.message, fields[0].description].filter(Boolean).join('\n') };
  return {
    fields,
    respond: (answers: Record<string, unknown>): FormResponse => {
      const entries: Array<[string, Value]> = [];
      for (const field of fields) {
        const answer = Object.hasOwn(answers, field.id) ? answers[field.id] : undefined;
        const value = readValue(properties[field.id], field, answer);
        if (value !== undefined) entries.push([field.id, value]);
        else if (required.has(field.id) || answer !== undefined) return { action: 'decline' };
      }
      return { action: 'accept', content: Object.fromEntries(entries) };
    },
  };
}

export const presentAntigravityElicitation: AcpFormElicitationHandler = async (request, context) => {
  const form = prepareAntigravityElicitation(request);
  if (!form) return { action: 'decline' };
  return presentForm(form, context, 'antigravity-acp');
};

async function presentForm(
  form: NonNullable<ReturnType<typeof prepareAntigravityElicitation>>,
  context: PromptContext,
  source: string,
): Promise<FormResponse> {
  const { sessionId, workspacePath, signal } = context;
  if (signal.aborted) return { action: 'cancel' };
  // Decline unrelated requests without publishing a widget or granting permission.
  if (isAwmWorker((await AISessionsRepository.get(sessionId))?.metadata)) return { action: 'decline' };
  const promptId = `acp-elicitation-${randomUUID()}`;
  const input = { fields: form.fields };
  await persistInteractivePromptToolUse({
    sessionId, toolUseId: promptId, toolName: TOOL_NAME, input, source,
  });
  const result = await handleRequestUserInput(input, sessionId, workspacePath, { id: promptId }, { signal });
  if (signal.aborted && result.isError) {
    await persistInteractivePromptToolResult({
      sessionId, toolUseId: promptId, result: { cancelled: true, answers: {} }, isError: true, source,
    });
    return { action: 'cancel' };
  }
  const text = result.content.find((item) => item.type === 'text');
  const response = text?.type === 'text' && text.text.startsWith('{') ? JSON.parse(text.text) as PromptResult : {};
  if (signal.aborted || response.cancelled) return { action: 'cancel' };
  if (result.isError) return { action: 'decline' };
  return form.respond(response.answers ?? {});
}

export async function presentCodexElicitation(raw: unknown, context: PromptContext) {
  const request = raw as FormRequest & { serverName?: string };
  if (request?.mode !== 'form' || request.requestedSchema?.type !== 'object'
    || typeof request.message !== 'string') return { action: 'decline' as const };
  const form = prepareAntigravityElicitation({
    ...request, message: [request.serverName, request.message].filter(Boolean).join(' — '),
  });
  return form ? presentForm(form, context, 'openai-codex') : { action: 'decline' as const };
}

interface CodexQuestion {
  id: string;
  question: string;
  isSecret?: boolean;
  isOther?: boolean;
  options?: { label: string; description?: string }[] | null;
}

export async function presentCodexQuestion(raw: unknown, context: PromptContext) {
  const questions = (raw as { questions?: CodexQuestion[] })?.questions;
  const answers: Record<string, { answers: string[] }> = Object.create(null);
  // Durable prompts are visible in history. Never collect secrets here.
  if (!Array.isArray(questions) || !questions.length
    || questions.some(q => !q?.id || !q.question || q.isSecret)) return { answers };
  const fields = questions.map((q, i): RequestUserInputField => {
    const base = { id: 'q' + i, label: q.question };
    return q.options?.length ? {
      ...base, type: 'singleSelect', allowOther: q.isOther === true,
      options: q.options.map((o, index) => ({ id: String(index), label: o.label, description: o.description })),
    } : { ...base, type: 'editText', format: 'plain', initialText: '' };
  });
  await presentForm({ fields, respond: values => {
    questions.forEach((q, i) => {
      const value = values['q' + i] as { text?: string; selectedId?: string; otherText?: string } | undefined;
      const answer = !q.options?.length ? value?.text
        : q.isOther && value?.selectedId === '__other__' ? value.otherText
        : q.options[Number(value?.selectedId)]?.label;
      if (typeof answer === 'string') answers[q.id] = { answers: [answer] };
    });
    return { action: 'accept', content: {} };
  } }, context, 'openai-codex');
  return { answers };
}
