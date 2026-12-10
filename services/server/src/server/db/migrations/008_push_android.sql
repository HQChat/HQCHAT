-- Android phones register an FCM registration token (src/server/fcm.ts). It
-- has one environment, production, so the environment check is unchanged.

ALTER TABLE push_tokens DROP CONSTRAINT push_tokens_platform_check;
ALTER TABLE push_tokens ADD CONSTRAINT push_tokens_platform_check CHECK (platform IN ('ios', 'macos', 'android'));
