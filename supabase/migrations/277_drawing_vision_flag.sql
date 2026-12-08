-- 277_drawing_vision_flag.sql
--
-- G-8 of docs/GUN_DRAWING_PART_HIGHLIGHT.md (sections 4.4 and 6.3).
--
-- drawing_vision_enabled: the vision fallback for balloon boxes. Off by
-- default (GD-5). The switch route (api/spare_matrix/drawings/vision.js)
-- turns it on only after a measurement of at least 30 reviewed balloons.
--
-- gun_drawings.vision_eval: the last vision measurement of one drawing against
-- its reviewed balloons (confirmed or manual callouts):
--   { tp, fp, unscored, truths, pages, model, cost_usd, measured_at }
-- A re-index does not touch it.

alter table tenant_settings add column if not exists drawing_vision_enabled boolean not null default false;
alter table gun_drawings add column if not exists vision_eval jsonb;
