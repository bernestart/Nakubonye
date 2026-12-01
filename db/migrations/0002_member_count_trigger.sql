-- 0002_member_count_trigger.sql
-- Applied manually in Neon SQL Editor on 2026-12-01.
-- Keeps communities.member_count in sync with community_memberships
-- (join, leave, and cascade deletes from account deletion).

CREATE OR REPLACE FUNCTION sync_community_member_count() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE communities SET member_count = COALESCE(member_count, 0) + 1 WHERE id = NEW.community_id;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE communities SET member_count = GREATEST(COALESCE(member_count, 0) - 1, 0) WHERE id = OLD.community_id;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER trg_community_member_count
  AFTER INSERT OR DELETE ON community_memberships
  FOR EACH ROW EXECUTE FUNCTION sync_community_member_count();

-- One-time recount (safe to re-run)
UPDATE communities c
SET member_count = (SELECT count(*) FROM community_memberships m WHERE m.community_id = c.id);
