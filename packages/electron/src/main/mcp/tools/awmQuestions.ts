/** Only assigned workers have a report channel. Ordinary sessions keep their prompts. */
export function isAwmWorker(metadata: unknown): boolean {
  const data = metadata as {
    sessionOwner?: { extensionId?: string };
    ownerMetadata?: { awm?: { runId?: string } };
  } | undefined;
  return data?.sessionOwner?.extensionId === 'com.marius.awm' && !!data.ownerMetadata?.awm?.runId;
}

export function redirectAwmQuestion() {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: 'Send owner decisions in the questions field of awm_report with options and a recommendation. Do not wait for input in this session.' }],
  };
}
