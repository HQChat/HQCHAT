import { logger } from "@hqchat/common/logger";
import { type ApnsDevice, ApnsService, type SendOutcome } from "./apns";
import { DB, type PushEnvironment, type PushPlatform } from "./db/api";
import { type FcmOutcome, FcmService } from "./fcm";

/** Why a wake was or was not delivered, whichever service carried it. */
export type WakeOutcome = SendOutcome | FcmOutcome;

/** What the router needs, injectable for tests. */
export interface WakeDeps {
  getPushToken: (id: string) => Promise<{ platform: PushPlatform; environment: PushEnvironment; token: string } | null>;
  apns: (device: ApnsDevice, title: string, body: string) => Promise<SendOutcome>;
  fcm: (token: string, title: string, body: string) => Promise<FcmOutcome>;
}

/**
 * Wakes one peer's registered device: looks it up once, then sends through
 * APNs for an iPhone or a Mac and FCM for an Android phone. Never throws.
 */
export function createWakeSender(deps: WakeDeps) {
  return async (id: string, title: string, body: string): Promise<WakeOutcome> => {
    try {
      const device = await deps.getPushToken(id);
      if (!device) return "no-token";
      if (device.platform === "android") return await deps.fcm(device.token, title, body);
      return await deps.apns({ ...device, platform: device.platform }, title, body);
    } catch (e) {
      logger.error(`[push] looking up a device failed: ${(e as Error).message}`);
      return "error";
    }
  };
}

/** The production router: the push-token table, APNs and FCM. */
export const sendWake = createWakeSender({
  getPushToken: (id) => DB.getPushToken(id),
  apns: (device, title, body) => ApnsService.sendTo(device, title, body),
  fcm: (token, title, body) => FcmService.sendTo(token, title, body),
});
