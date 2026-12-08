-- 275_gun_drawings_index.sql
--
-- Gun drawings: more formats, revisions, and the columns the drawing index
-- (G-4) writes. Design: docs/GUN_DRAWING_PART_HIGHLIGHT.md, section 6.1.
--
--   format        + 'dxf' (was stored as 'dwg') and 'image' (PNG/JPEG/TIFF/WebP)
--   status        + 'superseded': an older revision that a new one replaced.
--                   The committed-unique index (197) covers only 'committed',
--                   so a superseded row frees the (matrix, gun, kind) slot.
--   match_status  + 'new_revision': a person chose "Replace (new revision)"
--                   on a duplicate row; commit supersedes the old row.
--
-- New nullable columns:
--   bom_asset_id       copied from spare_matrix_rows.bom_asset_id at commit,
--                      so the item master finds a drawing without a matrix
--   drawing_no, revision   from the title block (written by the index, G-4)
--   supersedes_id      the committed row this one replaced
--   extraction_run_id  the assembly_bom run that read the parts list (G-4)
--   index_status, index_detail, indexed_at   the drawing index state (G-4)
--
-- The three checks below were declared inline in 197, so they carry the
-- Postgres default names <table>_<column>_check.
--
-- Forward-only and idempotent. Applies MANUALLY.

alter table gun_drawings drop constraint if exists gun_drawings_format_check;
alter table gun_drawings add constraint gun_drawings_format_check
  check (format in ('pdf', 'dwg', 'dxf', 'image', 'step', 'link'));

alter table gun_drawings drop constraint if exists gun_drawings_status_check;
alter table gun_drawings add constraint gun_drawings_status_check
  check (status in ('staged', 'committed', 'discarded', 'superseded'));

alter table gun_drawings drop constraint if exists gun_drawings_match_status_check;
alter table gun_drawings add constraint gun_drawings_match_status_check
  check (match_status in ('matched', 'matched_suffix', 'ambiguous', 'unmatched',
    'wrong_type', 'duplicate', 'resolved', 'new_revision'));

alter table gun_drawings add column if not exists bom_asset_id uuid references bom_assets(id) on delete set null;
alter table gun_drawings add column if not exists drawing_no text;
alter table gun_drawings add column if not exists revision text;
alter table gun_drawings add column if not exists supersedes_id uuid references gun_drawings(id) on delete set null;
alter table gun_drawings add column if not exists extraction_run_id uuid references extraction_runs(id) on delete set null;
alter table gun_drawings add column if not exists index_status text not null default 'not_indexed';
alter table gun_drawings drop constraint if exists gun_drawings_index_status_check;
alter table gun_drawings add constraint gun_drawings_index_status_check
  check (index_status in ('not_indexed', 'indexing', 'indexed', 'needs_review', 'failed', 'unsupported'));
alter table gun_drawings add column if not exists index_detail jsonb not null default '{}'::jsonb;
alter table gun_drawings add column if not exists indexed_at timestamptz;

create index if not exists gun_drawings_asset_idx
  on gun_drawings (tenant_id, bom_asset_id) where status = 'committed';

-- .dxf files were stored as format 'dwg' before this migration.
update gun_drawings set format = 'dxf'
  where format = 'dwg' and original_filename ilike '%.dxf';

comment on column gun_drawings.supersedes_id is
  'The committed gun_drawings row this one replaced as a new revision. The old row has status superseded.';
comment on column gun_drawings.bom_asset_id is
  'The gun''s BOM asset, copied from spare_matrix_rows.bom_asset_id (or resolved from gun_no) at commit.';
