// Which files a chat's turn may read. Pure path logic: nothing here touches the disk.
import path from 'node:path';

/** Directory name for a chat inside a shared parent (work directory root, attachment inbox). Never leaves that parent. */
export function chatDirName(chatId: string): string {
  return chatId.replace(/[^A-Za-z0-9_-]/g, '_') || '_';
}

export interface ReadBoundary {
  /** The connector's own state: never readable, whatever the chat was given. */
  protectedPaths: string[];
  /** Areas that hold every chat's files; unreadable except for `allowed`. */
  otherChats: string[];
  /** The turn's own directories inside `otherChats`. */
  allowed: string[];
}

const norm = (p: string): string => path.resolve(p);
const isInside = (child: string, parent: string): boolean => child !== parent && child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
const isInsideOrSame = (child: string, parent: string): boolean => child === parent || isInside(child, parent);
const unique = (items: string[]): string[] => [...new Set(items)];

/**
 * The read boundary of one turn.
 * - A chat area that one of the turn's own directories equals or contains is not denied: the chat was given all of it.
 * - A turn's own directory becomes an exception only when it lies strictly inside a denied chat area, outside every
 *   protected path, and contains no denied path itself. An exception can therefore never reopen protected state.
 */
export function readBoundary(input: { protectedPaths: string[]; chatAreas: string[]; own: string[] }): ReadBoundary {
  const protectedPaths = unique(input.protectedPaths.map(norm));
  const own = unique(input.own.map(norm));
  const otherChats = unique(input.chatAreas.map(norm)).filter((area) => !own.some((dir) => isInsideOrSame(area, dir)));
  const denied = [...protectedPaths, ...otherChats];
  const allowed = own.filter((dir) => otherChats.some((area) => isInside(dir, area))
    && !protectedPaths.some((p) => isInsideOrSame(dir, p))
    && !denied.some((p) => isInsideOrSame(p, dir)));
  return { protectedPaths, otherChats, allowed };
}

/** Everything the turn may not read, before the exceptions in `allowed`. */
export function deniedPaths(boundary: ReadBoundary): string[] {
  return [...boundary.protectedPaths, ...boundary.otherChats];
}
