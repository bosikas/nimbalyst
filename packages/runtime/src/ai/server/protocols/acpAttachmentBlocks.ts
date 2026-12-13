import type { ContentBlock } from '@agentclientprotocol/sdk';
import { promises as fs } from 'fs';
import { buildDocumentAttachmentPromptText } from '../providers/codex/documentAttachmentPrompt';
import type { ProtocolMessage } from './ProtocolInterface';

export interface AcpAttachmentOptions {
  /** Agent accepts inline audio blocks and embedded base64 PDF/audio/video resources (e.g. agy 1.5.27+). */
  supportsMultimodalResources?: boolean;
}

export async function buildAcpAttachmentBlocks(
  attachments: ProtocolMessage['attachments'],
  options?: AcpAttachmentOptions,
): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  const multimodal = options?.supportsMultimodalResources === true;
  for (const attachment of attachments ?? []) {
    if (!attachment.filepath) continue;
    const mimeType = attachment.mimeType ?? 'application/octet-stream';
    if (attachment.type === 'image') {
      const data = await fs.readFile(attachment.filepath);
      blocks.push({
        type: 'image',
        data: data.toString('base64'),
        mimeType,
        uri: `file://${attachment.filepath}`,
      });
    } else if (multimodal && mimeType.startsWith('audio/')) {
      const data = await fs.readFile(attachment.filepath);
      blocks.push({
        type: 'audio',
        data: data.toString('base64'),
        mimeType,
      });
    } else if (multimodal && (attachment.type === 'pdf' || mimeType === 'application/pdf' || mimeType.startsWith('video/'))) {
      const data = await fs.readFile(attachment.filepath);
      blocks.push({
        type: 'resource',
        resource: {
          uri: `file://${attachment.filepath}`,
          blob: data.toString('base64'),
          mimeType: attachment.type === 'pdf' && mimeType === 'application/octet-stream' ? 'application/pdf' : mimeType,
        },
      });
    } else if (attachment.type === 'document' || attachment.type === 'pdf') {
      blocks.push({ type: 'text', text: await buildDocumentAttachmentPromptText(attachment) });
    }
  }
  return blocks;
}
