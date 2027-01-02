import { logger } from "@hqchat/common/logger";
import { DB } from "./db/api";
import { EMQX } from "./emqx";
import { setting } from "./limits";

/** Changes of one account's word on the lanes, per hour, that its friends are told of at once. */
const LANE_CHANGES_TOLD_PER_HOUR = setting("LANE_CHANGES_TOLD_PER_HOUR", 6);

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
      // A client changes its word when it first follows the lanes or the
      // broker refuses it a subscription. Past a few changes in an hour only
      // the account itself is told: its friends read their lists within the
      // half hour, and meanwhile both sides still read the shared topic.
      const told = (await DB.bumpCounter(`lanes:told:${id}`, 60 * 60)) <= LANE_CHANGES_TOLD_PER_HOUR;
      if (!told) logger.warn(`[lanes] ${id.slice(0, 12)}… changed its word again: friends not told`);
      await EMQX.notifyGraphChanged(told ? [id, ...friends] : [id]);
    } catch (e) {
      logger.warn(`[lanes] nudge after a change failed: ${(e as Error).message}`);
    }
  }
  return follows;
}
