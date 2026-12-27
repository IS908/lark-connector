// Ported from codex-lark-plugin v2.22.0: src/inbound-attachment-downloader.ts
import path from 'node:path';
import { appConfig } from '../../config.js';
import { chatDirName } from '../../domain/chat-files.js';
import { debugLog } from './debug-log.js';
import { isFeishuTimeoutError, withTimeout } from './feishu-retry.js';
import { writeSdkResource } from './sdk-resource.js';

export interface InboundAttachmentMessage {
  messageId: string;
  /** The chat the message came from: its attachments are stored in that chat's own directory. */
  chatId: string;
  imagePath?: string;
  imagePaths?: string[];
  downloadedImageFileKeys?: string[];
  filePaths?: string[];
  attachmentErrors?: string[];
}

export interface InboundResourceDescriptor {
  type?: string;
  fileKey?: string;
  fileName?: string;
}

export interface InboundDownloadTransport {
  downloadResource(messageId: string, fileKey: string, resourceType: 'image' | 'file'): Promise<unknown>;
}

export interface WriteInboundResourceOptions {
  maxBytes?: number;
  timeoutMs?: number;
}

export interface InboundAttachmentDownloadOptions {
  inboxDir?: string;
  maxBytes?: number;
  timeoutMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  writeResource?: (
    data: unknown,
    filePath: string,
    options: WriteInboundResourceOptions,
  ) => Promise<void>;
}

interface ResourceDownloadRequest {
  messageId: string;
  chatId: string;
  fileKey: string;
  resourceType: 'image' | 'file';
  fileName: string;
  logPrefix: string;
}

function optionNow(options: InboundAttachmentDownloadOptions): number {
  return options.now?.() ?? Date.now();
}

/** One directory per chat, so a chat's agent can be given its own attachments and nobody else's. */
function chatInboxDir(options: InboundAttachmentDownloadOptions, chatId: string): string {
  return path.join(options.inboxDir ?? appConfig.inboxDir, chatDirName(chatId));
}

/** File names come from the sender: no path separators, control characters or line breaks may survive. */
function safeResourceName(fileName: string, fallback: string): string {
  return fileName.replace(/[\\/:\u0000-\u001f\u007f\u2028\u2029]/g, '_').slice(0, 120) || fallback;
}

/** One bounded line of text, safe to show to an agent. */
function oneLineText(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, max);
}

function setDownloadedImagePaths(
  message: InboundAttachmentMessage,
  downloads: Array<{ path: string; fileKey: string }>,
): void {
  const downloadedPaths = downloads.map((download) => download.path);
  message.downloadedImageFileKeys = downloads.map((download) => download.fileKey);
  if (downloadedPaths.length === 1) {
    message.imagePath = downloadedPaths[0];
    message.imagePaths = undefined;
  } else if (downloadedPaths.length > 1) {
    message.imagePath = undefined;
    message.imagePaths = downloadedPaths;
  }
}

export async function downloadInboundResource(
  transport: InboundDownloadTransport,
  request: ResourceDownloadRequest,
  options: InboundAttachmentDownloadOptions = {},
  /** Added for lark-connector: told why, when nothing was downloaded. */
  onFailure?: (reason: string) => void,
): Promise<string | undefined> {
  const log = options.log ?? debugLog;
  // Added for lark-connector: a time limit on the request itself. Without one, a request that gets no
  // answer (the lid was closed, the network changed) holds the whole chat: the channel hands over one
  // message of a chat at a time, and this runs before the message is queued.
  const timeoutMs = positiveOr(options.timeoutMs, appConfig.downloadTimeoutMs);
  try {
    const data = await withTimeout(
      transport.downloadResource(request.messageId, request.fileKey, request.resourceType),
      timeoutMs,
      `inbound ${request.resourceType} download`,
    );
    if (!data) {
      onFailure?.('download failed: empty response');
      return undefined;
    }

    const filePath = path.join(chatInboxDir(options, request.chatId), request.fileName);
    await (options.writeResource ?? writeSdkResource)(data, filePath, {
      maxBytes: options.maxBytes ?? appConfig.downloadMaxBytes,
      timeoutMs: options.timeoutMs ?? appConfig.downloadTimeoutMs,
    });
    log(`${request.logPrefix} Downloaded ${request.resourceType} ${request.fileKey} -> ${filePath}`);
    return filePath;
  } catch (err) {
    log(`${request.logPrefix} Failed to download ${request.resourceType} ${request.fileKey}: ${err}`);
    onFailure?.(describeFileDownloadFailure(err, options.maxBytes ?? appConfig.downloadMaxBytes, timeoutMs));
    return undefined;
  }
}

export async function addSdkImageDownloads(
  message: InboundAttachmentMessage,
  resources: InboundResourceDescriptor[],
  transport: InboundDownloadTransport | undefined,
  options: InboundAttachmentDownloadOptions = {},
): Promise<void> {
  if (!transport?.downloadResource) return;
  const imageResources = resources.filter((resource) => resource.type === 'image' && resource.fileKey);
  if (imageResources.length === 0) return;

  const downloads: Array<{ path: string; fileKey: string }> = [];
  const errors: string[] = [];
  for (const resource of imageResources) {
    const fileKey = resource.fileKey!;
    const safeName = safeResourceName(resource.fileName ?? 'image.png', fileKey);
    const downloaded = await downloadInboundResource(transport, {
      messageId: message.messageId,
      chatId: message.chatId,
      fileKey,
      resourceType: 'image',
      fileName: `${optionNow(options)}-${fileKey}-${safeName}`,
      logPrefix: '[sdk-channel]',
    }, options, (reason) => errors.push(oneLineText(`${safeResourceName(resource.fileName ?? 'image', 'image')}: ${reason}`, 300)));
    if (downloaded) downloads.push({ path: downloaded, fileKey });
  }

  setDownloadedImagePaths(message, downloads);
  // Added for lark-connector: an image that did not arrive is said, like a file. Otherwise the agent
  // answers as if nothing had been attached.
  if (errors.length > 0) message.attachmentErrors = [...(message.attachmentErrors ?? []), ...errors];
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function describeFileDownloadFailure(err: unknown, maxBytes: number, timeoutMs: number): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/exceeds maxBytes/.test(text)) return `larger than the ${maxBytes} bytes download limit`;
  if (isFeishuTimeoutError(err) || /timed out/.test(text)) return `download timed out after ${timeoutMs} ms`;
  return `download failed: ${text.replace(/\s+/g, ' ').slice(0, 200)}`;
}

/**
 * Download every inbound `file` resource of a message into the inbox
 * directory. Not part of the reference project, which fetched files on demand
 * through a tool call.
 *
 * Never throws: a file that is too large, times out or fails to download is
 * skipped and one reason per file is appended to `message.attachmentErrors`.
 * `message.filePaths` is only set when at least one file arrived.
 *
 * `timeoutMs` covers the whole download of one file (fetch plus write to
 * disk). `maxBytes` is enforced while writing: a streamed response is cut off
 * as soon as it crosses the limit, a response the transport already buffered
 * is rejected before anything is written.
 */
export async function addSdkFileDownloads(
  message: InboundAttachmentMessage,
  resources: InboundResourceDescriptor[],
  transport: InboundDownloadTransport | undefined,
  options: InboundAttachmentDownloadOptions = {},
): Promise<void> {
  if (!transport?.downloadResource) return;
  const fileResources = resources.filter((resource) => resource.type === 'file' && resource.fileKey);
  if (fileResources.length === 0) return;

  const log = options.log ?? debugLog;
  const maxBytes = positiveOr(options.maxBytes, appConfig.downloadMaxBytes);
  const timeoutMs = positiveOr(options.timeoutMs, appConfig.downloadTimeoutMs);
  const paths: string[] = [];
  const errors: string[] = [];

  for (const resource of fileResources) {
    const fileKey = resource.fileKey!;
    const displayName = resource.fileName || fileKey;
    const safeKey = safeResourceName(fileKey, 'file');
    const safeName = safeResourceName(resource.fileName ?? 'file.bin', safeKey);
    const filePath = path.join(chatInboxDir(options, message.chatId), `${optionNow(options)}-${safeKey}-${safeName}`);
    const deadline = Date.now() + timeoutMs;
    try {
      const data = await withTimeout(
        transport.downloadResource(message.messageId, fileKey, 'file'),
        timeoutMs,
        'inbound file download',
      );
      if (!data) throw new Error('empty response');
      await (options.writeResource ?? writeSdkResource)(data, filePath, {
        maxBytes,
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      log(`[sdk-channel] Downloaded file ${fileKey} -> ${filePath}`);
      paths.push(filePath);
    } catch (err) {
      const reason = describeFileDownloadFailure(err, maxBytes, timeoutMs);
      log(`[sdk-channel] Failed to download file ${fileKey}: ${reason}`);
      errors.push(oneLineText(`${safeResourceName(displayName, 'file')}: ${reason}`, 300));
    }
  }

  if (paths.length > 0) message.filePaths = [...(message.filePaths ?? []), ...paths];
  if (errors.length > 0) message.attachmentErrors = [...(message.attachmentErrors ?? []), ...errors];
}
