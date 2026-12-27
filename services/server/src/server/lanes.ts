import { logger } from "@hqchat/common/logger";
import { DB } from "./db/api";
import { EMQX } from "./emqx";

/**
 * Records whether `id`'s client follows the lanes of its friendships
 * (cv/{id}/0|1, hs/{id}/0|1) and returns what the server now holds.
 *
 * When that changes, every row between this account and a friend may say
 * something else, and clients read /friends when told to, not on a clock:
 * the account and its friends are nudged. A nudge that fails is logged and
 * fails nothing, since a client reads its list again within the half hour;
 * until it does, a member who writes where the other left is still read
 * (both go on reading the shared topic).
 */
export async function setLanes(id: string, follows: boolean): Promise<boolean> {
  const friends = await DB.setFollowsLanes(id, follows);
  if (friends?.length) {
    try {
      await EMQX.notifyGraphChanged([id, ...friends]);
    } catch (e) {
      logger.warn(`[lanes] nudge after a change failed: ${(e as Error).message}`);
    }
  }
  return follows;
}
