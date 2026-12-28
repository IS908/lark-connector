// Whether the person who created a job is still in the chat it reports to. Where a chat is on the allow
// list, being in it is what lets a person use the bot there; a job is a standing instruction to run an
// agent as the machine's user, and must not outlive that.

/** How long an answer about a chat is used. A job that runs every few minutes must not ask every time. */
const ROSTER_TTL_MS = 6 * 60 * 60_000;

export interface ChatMembership {
  /** True only on a clear answer: Feishu named who is in the chat, and this person is not among them. */
  left(chatId: string, userId: string): Promise<boolean>;
}

export function createChatMembership(deps: {
  members: (chatId: string) => Promise<Array<{ id: string }>>;
  now?: () => number;
  log?: (line: string) => void;
}): ChatMembership {
  const now = deps.now ?? Date.now;
  /** `ids` is null when Feishu gave no usable answer: nobody is taken to have left on that. */
  const rosters = new Map<string, { at: number; ids: Set<string> | null }>();
  return {
    async left(chatId, userId) {
      let known = rosters.get(chatId);
      if (!known || now() - known.at > ROSTER_TTL_MS) {
        let ids: Set<string> | null = null;
        try {
          const list = await deps.members(chatId);
          // An empty list is what a chat that cannot be read looks like, not a chat without people.
          if (list.length > 0) ids = new Set(list.map((member) => member.id));
        } catch (err) {
          deps.log?.(`[jobs] who is in ${chatId} could not be read (${err instanceof Error ? err.message : String(err)}); its jobs run as if their creators were still there`);
        }
        known = { at: now(), ids };
        rosters.set(chatId, known);
      }
      return known.ids !== null && !known.ids.has(userId);
    },
  };
}
