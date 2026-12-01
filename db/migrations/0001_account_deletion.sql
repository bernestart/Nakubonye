-- 0001_account_deletion.sql
-- Applied manually in Neon SQL Editor on 2026-12-01 (pre-launch).
-- Meta rule: messages and conversations survive account deletion (SET NULL, shown as "Nakubonye user").
-- Everything else a user owns is removed through ON DELETE CASCADE from profiles.
BEGIN;

TRUNCATE TABLE daily_dm_usage;
ALTER TABLE daily_dm_usage ALTER COLUMN user_id TYPE uuid USING user_id::uuid;
ALTER TABLE daily_dm_usage ADD CONSTRAINT daily_dm_usage_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE;

DELETE FROM monetization_applications a
  WHERE a.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = a.user_id);
DELETE FROM post_feedback f
  WHERE f.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = f.user_id);
DELETE FROM post_snoozes s
  WHERE NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = s.user_id)
     OR NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = s.snoozed_user_id);

ALTER TABLE monetization_applications ADD CONSTRAINT monetization_applications_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE;
ALTER TABLE post_feedback ADD CONSTRAINT post_feedback_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE;
ALTER TABLE post_snoozes ADD CONSTRAINT post_snoozes_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE;
ALTER TABLE post_snoozes ADD CONSTRAINT post_snoozes_snoozed_user_id_fkey
  FOREIGN KEY (snoozed_user_id) REFERENCES profiles(id) ON DELETE CASCADE;

ALTER TABLE messages ALTER COLUMN sender_id DROP NOT NULL;
ALTER TABLE messages DROP CONSTRAINT messages_sender_id_fkey;
ALTER TABLE messages ADD CONSTRAINT messages_sender_id_fkey
  FOREIGN KEY (sender_id) REFERENCES profiles(id) ON DELETE SET NULL;

ALTER TABLE group_messages ALTER COLUMN sender_id DROP NOT NULL;
ALTER TABLE group_messages DROP CONSTRAINT group_messages_sender_id_fkey;
ALTER TABLE group_messages ADD CONSTRAINT group_messages_sender_id_fkey
  FOREIGN KEY (sender_id) REFERENCES profiles(id) ON DELETE SET NULL;

ALTER TABLE community_messages ALTER COLUMN sender_id DROP NOT NULL;
ALTER TABLE community_messages DROP CONSTRAINT community_messages_sender_id_fkey;
ALTER TABLE community_messages ADD CONSTRAINT community_messages_sender_id_fkey
  FOREIGN KEY (sender_id) REFERENCES profiles(id) ON DELETE SET NULL;

ALTER TABLE conversations DROP CONSTRAINT conversations_initiator_id_fkey;
ALTER TABLE conversations ADD CONSTRAINT conversations_initiator_id_fkey
  FOREIGN KEY (initiator_id) REFERENCES profiles(id) ON DELETE SET NULL;
ALTER TABLE conversations DROP CONSTRAINT conversations_recipient_id_fkey;
ALTER TABLE conversations ADD CONSTRAINT conversations_recipient_id_fkey
  FOREIGN KEY (recipient_id) REFERENCES profiles(id) ON DELETE SET NULL;

ALTER TABLE badge_requests DROP CONSTRAINT badge_requests_reviewed_by_fkey;
ALTER TABLE badge_requests ADD CONSTRAINT badge_requests_reviewed_by_fkey
  FOREIGN KEY (reviewed_by) REFERENCES profiles(id) ON DELETE SET NULL;

ALTER TABLE service_bookings DROP CONSTRAINT service_bookings_cancelled_by_fkey;
ALTER TABLE service_bookings ADD CONSTRAINT service_bookings_cancelled_by_fkey
  FOREIGN KEY (cancelled_by) REFERENCES profiles(id) ON DELETE SET NULL;

COMMIT;
