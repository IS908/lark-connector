import fs from 'node:fs/promises';
import path from 'node:path';
import { localImageTargets } from '../lark/feishu-card.js';
import type { ReplyInlineImage } from '../lark/reply-sender.js';
import { MAX_SEND_IMAGE_BYTES, prepareLocalFile, type SendLimits } from './send-message.js';

/** The images of one answer, ready for the reply sender. */
export interface InlineImages {
  /** One entry per image the answer names by a local path; without a `path` the image may not or could not be sent. */
  images: ReplyInlineImage[];
  /** Why an image is not sent, for the log. */
  problems: string[];
  /** Removes the copies made for the upload. Call it once the answer was sent. */
  cleanup(): Promise<void>;
}

/** Finds the local images an answer names and checks each as a file a turn in `from` asks to send. */
export type InlineImageResolver = (text: string, from: { cwd: string; ownDirs?: string[] }) => Promise<InlineImages>;

/** More pictures than this in one answer are not sent: the rest leave a note where they were written. */
export const MAX_INLINE_IMAGES = 10;
/** What Feishu takes as an image. Anything else is not read at all. */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.heic']);
/** Feishu refuses a larger image. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * Lets an answer show pictures in place: `![caption](/path/to/figure.png)` in the answer text names a
 * local file, which is checked as a file the `send_message` action is asked to send (same boundary, same
 * copy before upload) and must also lie inside one of the turn's own directories. Nothing can be sent
 * this way that the action would refuse; a task run, which has no actions, sends from its work directory only.
 */
export function inlineImageResolver(deps: {
  /** The connector's own credentials and state. */
  protectedPaths?: string[];
  /** Areas that hold every chat's files: a turn sends only from its own directories there. */
  chatAreas?: string[];
  /** A directory only the connector uses; the checked file is copied there and the copy is what gets uploaded. */
  stagingDir?: string;
}): InlineImageResolver {
  const limits: SendLimits = { protectedPaths: deps.protectedPaths ?? [], chatAreas: deps.chatAreas ?? [] };
  return async (text, from) => {
    const staged: string[] = [];
    const images: ReplyInlineImage[] = [];
    const problems: string[] = [];
    let accepted = 0;
    for (const target of text.includes('![') ? localImageTargets(text) : []) {
      const refused = (reason: string): void => {
        images.push({ target });
        problems.push(`${path.basename(target)}: ${reason}`);
      };
      if (!IMAGE_EXTENSIONS.has(path.extname(target).toLowerCase())) {
        refused('not an image file by its name');
        continue;
      }
      if (accepted >= MAX_INLINE_IMAGES) {
        refused(`more than ${MAX_INLINE_IMAGES} images in one answer`);
        continue;
      }
      const prepared = await prepareLocalFile(
        target, { cwd: from.cwd, ...(from.ownDirs ? { ownDirs: from.ownDirs } : {}), currentImagePaths: [] },
        { limits, ownOnly: true, maxBytes: MAX_SEND_IMAGE_BYTES, ...(deps.stagingDir ? { stagingDir: deps.stagingDir } : {}) }, staged,
      );
      if ('error' in prepared) {
        refused(prepared.error);
        continue;
      }
      const size = await fs.stat(prepared.path).then((s) => s.size, () => 0);
      if (size === 0 || size > MAX_IMAGE_BYTES) {
        refused(size === 0 ? 'the file is empty' : 'larger than 10 MB');
        continue;
      }
      images.push({ target, path: prepared.path });
      accepted++;
    }
    return {
      images,
      problems,
      cleanup: async () => {
        for (const dir of staged) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      },
    };
  };
}
