// The database API, one module per aggregate, behind a single `DB` facade.

import { logger } from "@hqchat/common/logger";
import { admin } from "./admin";
import { friends } from "./friends";
import { groups } from "./groups";
import { media } from "./media";
import { disconnect } from "./pg";
import { prekeys } from "./prekeys";
import { push } from "./push";
import { reports } from "./reports";
import { sessions } from "./sessions";
import { supporters } from "./supporters";
import { usage } from "./usage";
import { users } from "./users";

export type { AdminBan, AdminReport, AdminSimReport, AdminStats, AdminUpload, AdminUser } from "./admin";
export type { FriendshipTopics } from "./friends";
export type { AdminRefusal, GroupEffects, GroupInvitation, GroupRow, RetiredMailbox } from "./groups";
export type { MediumPrekey } from "./prekeys";
export type { PushEnvironment, PushPlatform } from "./push";
export { REPORT_CATEGORIES, type ReportCategory } from "./reports";
export type { SessionInfo } from "./sessions";
export type { UsageDay, UsageSummary } from "./usage";
export type { IdentityRecord } from "./users";

export const DB = {
  ...users,
  ...supporters,
  ...friends,
  ...groups,
  ...reports,
  ...media,
  ...prekeys,
  ...push,
  ...sessions,
  ...usage,
  ...admin,

  disconnect(): Promise<void> {
    return disconnect().catch((e: Error) => logger.warn(`[pg] close: ${e.message}`));
  },
};
