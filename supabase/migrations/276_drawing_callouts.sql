-- 276_drawing_callouts.sql
--
-- One row per balloon found on a gun drawing, and one per row of the
-- drawing's parts list. The drawing index (G-4) writes them; the viewer
-- (G-5) and the part search (G-6) read them. Design:
-- docs/GUN_DRAWING_PART_HIGHLIGHT.md, sections 5 and 6.2.
--
-- Callouts belong to the FILE (document_id), not to a gun_drawings row: the
-- upload dedupes by hash, so one file can serve two guns (section 5.5).
-- They key on part_key = normPart(part_no) (line-compare.js), never on
-- bom_lines.id, which changes on every BOM re-import.
--
-- A re-index replaces the rows with link_status auto, needs_review or
-- unlinked, and keeps confirmed, rejected and manual rows (section 6.5).
--
-- Forward-only and idempotent. Applies MANUALLY. Needs 275 first (the index
-- route writes gun_drawings.index_status).

create table if not exists drawing_callouts (
  id uuid primary key default uuid_generate_v4(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  document_id uuid not null references documents(id) on delete cascade,
  page_no int,                -- null for a parts-list row that was not located
  kind text not null check (kind in ('balloon', 'parts_list_row')),
  label text,                 -- normalised balloon / item no
  label_raw text,
  -- Same shape as EvidenceBbox.bbox, so the PDF and image viewers render it
  -- unchanged: { x0, y0, x1, y1, page_width, page_height }, top-left origin,
  -- page units, rotation already applied.
  bbox jsonb,
  part_no text,
  part_key text,
  description text,
  qty numeric,
  source text not null check (source in ('text_layer', 'ocr', 'vision', 'dxf', 'manual')),
  detect_score numeric(4, 3),
  match_score numeric(4, 3),
  link_score numeric(4, 3),
  link_status text not null default 'needs_review'
    check (link_status in ('auto', 'needs_review', 'confirmed', 'rejected', 'unlinked')),
  link_detail jsonb not null default '{}'::jsonb,
  confirmed_by uuid,          -- ctx.user.id; no auth.users FK, as 159 does
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists drawing_callouts_part_idx on drawing_callouts (tenant_id, part_key);
create index if not exists drawing_callouts_doc_idx on drawing_callouts (tenant_id, document_id, page_no);

alter table drawing_callouts enable row level security;
drop policy if exists drawing_callouts_select on drawing_callouts;
create policy drawing_callouts_select on drawing_callouts
  for select using (tenant_id in (select current_tenant_ids()));
drop policy if exists drawing_callouts_write on drawing_callouts;
create policy drawing_callouts_write on drawing_callouts
  for all using (tenant_id in (select current_tenant_ids()))
  with check (tenant_id in (select current_tenant_ids()));

create or replace function drawing_callouts_touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end; $$;
drop trigger if exists drawing_callouts_updated_at on drawing_callouts;
create trigger drawing_callouts_updated_at before update on drawing_callouts
  for each row execute function drawing_callouts_touch_updated_at();

comment on table drawing_callouts is
  'Balloons and parts-list rows read from a gun drawing (per document), linked to a part with a score. Written by /api/spare_matrix/drawings/index.';
