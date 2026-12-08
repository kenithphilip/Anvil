# Gun drawings: find a part and see it highlighted

Design document, 2026-12-08. Docs only. Nothing is built. Decisions
accepted 2026-12-08 (section 11).

- **Base.** `main` at `d91fd688` (#646). File references are `path:line` at
  that commit. Migration references are `NNN:line`.
- **The request.** A part in the spare matrix is a part that a person can see
  on the gun's assembly drawing. A person finds the part (from the spare matrix
  or from the item master) and sees it highlighted on the drawing. Drawings
  arrive in bulk as PDF, like the gun part-list BOMs arrive in bulk as Excel,
  and also as other 2D formats.
- **Names used here.** PRs are G-1 to G-11. Owner decisions are GD-1 to GD-12, all accepted on 2026-12-08.
  Side findings are SF-1 to SF-6.
- **Migrations.** This design uses 275, 276 and 277. The highest number in an
  open PR is 270 (#640). The SO agent audit (#645) says its migrations start at
  271, so this design leaves 271 to 274 free for it. Migrations apply by hand,
  so merged is not applied.
- **House rules used here.** Reuse what exists. Every PR ships its caller.
  Every route fails closed on tenancy. Every new `requireAction` is registered
  in `SERVER_ACTIONS` and in `rbac.ts` `ACTIONS`. A highlight that points at
  the wrong part is worse than no highlight. Roles are named, people are not.

---

## 0. Summary

1. **Most of the pipe exists.** Anvil already bulk-uploads gun drawings and
   matches each file to a gun by file name (`gun_drawings`, migration 197,
   #357 to #359). It already reads an assembly drawing's title block and parts
   list with balloon numbers (DocAI kind `assembly_bom`, #291). It already
   stores the balloon number on each BOM line (`bom_lines.balloon_no`,
   183:22). It already reads glyph positions from a PDF text layer for free
   (#323). It already renders a PDF with clickable boxes over it
   (`PdfPagePreview`).
2. **What is missing is small and specific.** Nothing finds the balloon
   callouts on the drawing (the circled numbers with a leader line), and
   nothing stores where they are. Nothing links a balloon to a spare-matrix
   cell or an item master row. No screen opens a gun drawing at a part.
3. **The design.** Add one table of callouts (balloons and parts-list rows,
   each with a page and a box, and a link to a part number). Add an index step
   after commit: read the parts list with the existing extractor, find the
   balloons in the free text layer first, then OCR, then (behind a switch) a
   vision model. Score each link. Auto-accept only the clean ones. Put the rest
   in a review on the drawing. Reuse the existing PDF viewer for the
   highlight.
4. **Cost.** A text PDF costs one LLM call for the parts list, and the balloon
   search is free. A scanned page adds OCR at about $0.001 to $0.002 a page.
   The vision fallback is off by default.
5. **Size.** Three migrations (275 to 277). Eleven small PRs. G-1 to G-6 give
   the full feature for text PDFs. G-7 and G-8 add scanned drawings. G-9 adds
   revisions. G-10 and G-11 are later.

---

## 1. What exists today (verified)

### 1.1 Bulk upload per gun (`gun_drawings`, #357 to #359)

| Piece | Where | What it does |
|---|---|---|
| Table | `197:18-50` | One row per uploaded file. `matrix_id` (not null), `row_id`, `gun_no`, `kind` (`eg_sheet`, `drawing_2d`, `drawing_3d`), `format` (`pdf`, `dwg`, `step`, `link`), `document_id`, `match_status`, `status` (`staged`, `committed`, `discarded`), `approval_status` (provision only). |
| One committed file per gun and kind | `197:59-61` | Unique index on `(matrix_id, gun_no, kind) where status = 'committed'`. |
| Matcher | `src/api/_lib/gun-drawing-match.js:72-104` | File name only. Peels suffixes such as `_REV`, `_2D`, `(2)` (`:38`), tries exact then a loose tier. Statuses `matched`, `matched_suffix`, `ambiguous`, `unmatched`, `wrong_type`, `duplicate`. |
| Formats | `gun-drawing-match.js:12-19` | `.dxf` maps to format `dwg`. Images (`.png`, `.jpg`, `.tif`) are not accepted, so they stage as `wrong_type`. |
| Stage | `src/api/spare_matrix/drawings/stage.js:50-60` | A clean match for a gun that already has a committed file of that kind becomes `duplicate`. |
| Correct | `drawings/update.js:56-71` | A person reassigns the gun, changes the kind or discards. |
| Commit | `drawings/commit.js:47-70` | Commits clean rows. A second file for a committed gun and kind is left staged as `duplicate` (`:54-58`). There is no "new revision" path. |
| List, download | `drawings/list.js:39-41`, `drawings/download.js:26-27` | `drawing.download` gates the file. Other roles see that a drawing exists, without the file. |
| Screen | `src/v3-app/components/GunDrawingsPanel.tsx` | Opened from the spare matrix (`spares.tsx:1056-1057`). Uploads each file through `documents.upload(f, "gun_drawing", { autoScan: false })` (`:61-63`), then stages the batch (`:67`). |
| Upload dedupe | `src/client/anvil-client.js:630-650`, `src/api/documents/upload.js:105-125` | The client hashes the file. The server returns the existing document for the same bytes. So one file has one `documents` row, however often it is uploaded. |

### 1.2 Reading an assembly drawing (PDM P1, #288 to #293)

| Piece | Where | What it does |
|---|---|---|
| Extractor prompt and tool | `src/api/_lib/docai/claude.js:355-446` | Classifies the page, reads the title block (`drawing_no`, `revision`, `asset_code`, `title`, `sheet`, `scale`), and reads every parts-list row: `balloon_no`, `part_number`, `description`, `quantity`, `material`, `is_spare`, `bought_out`, plus `stated_line_count`. |
| Normaliser | `claude.js:1518-1546` | Lines carry `balloon_no`, `partNumber`, `description`, `quantity`. |
| Adapter list | `src/api/_lib/docai/index.js:127` | `assembly_bom: ["claude"]`. `gemini.js:167` and `:387` hold an `assembly_bom` prompt and schema, but the kind does not route to Gemini. |
| Bridge to the BOM | `src/api/_lib/assembly-bom-to-import.js:29-119` | Maps the extract to `{ asset, lines }` with `balloon_no` and warns on missing part numbers and on a line-count shortfall. |
| BOM write | `src/api/_lib/bom-import-core.js:32` | `importBom` writes `bom_assets`, then deletes and re-inserts `bom_lines` (`:86`), so a `bom_lines.id` does not survive a re-import. It persists `balloon_no` (`:19-26`). |
| Balloon column | `183:22-33` | `bom_lines.balloon_no`, `find_no`, and the index `(tenant_id, asset_id, balloon_no)`. |
| Where-used | `183:39-68`, `src/api/bom/where_used.js` | For a part, every assembly that contains it. |
| Screen | `src/v3-app/screens/bom-from-drawing.tsx` | One drawing at a time: extract, review, commit. PDF over 40 pages reads page 1 only (`src/api/docai/extract.js:43`, `:137-142`), and the screen warns (`bom-from-drawing.tsx:146-160`). The background worker has no `assembly_bom` writeback (`:150`). |
| DXF | `src/v3-app/lib/dxf-assembly.ts:1-26` | Client-side reader of TEXT, MTEXT and INSERT with ATTRIB. Each entity keeps its x and y. No DWG. |

### 1.3 Geometry and highlight (#323)

| Piece | Where | What it does |
|---|---|---|
| Free text layer | `src/api/_lib/docai/text_layer.js:163` | `extractTextLayer` with `unpdf`. Status `has_text`, `mixed`, `image_only`. |
| Text boxes | `text_layer.js:332-365` | `extractTextBlocks` returns `{ raw_pages: [{ index, width, height, blocks: [{ text, bbox }] }] }`, top-left origin. It groups glyph runs that share a baseline into one line (`:294-327`), capped at 40 pages and 500 blocks a page (`:287-288`). |
| Normalise | `src/api/_lib/docai/bbox-evidence.js:60-74` | `normaliseBbox` to 0..1. A box already in 0..1 passes through. |
| Stamp | `bbox-evidence.js:181-239`, `src/api/_lib/docai/run.js:1387-1419` | Every extraction run, of any kind, stamps `line._evidence = { page, bbox, bbox_norm }` on each normalised line, from OCR blocks or the text layer. So an `assembly_bom` run already locates each parts-list row. One block backs at most one line, and a line with no good block gets nothing (`:188-200`). |
| OCR | `src/api/_lib/docai/ocr_layer.js:24`, `src/api/_lib/mistral.js:62-83` | Mistral OCR with per-block boxes (`bbox_format: "xyxy"`). |
| PDF viewer | `src/v3-app/components/PdfPagePreview.tsx` | react-pdf canvas plus an SVG box per row (`:388-420`). Row shape `EvidenceBbox` (`:46-57`): `id`, `page_number`, `field_path`, `value`, `confidence`, `bbox: { x0, y0, x1, y1, page_width, page_height }`. Selection comes from `ReviewPaneSelectionProvider` (`ReviewPaneContext.tsx:71`). It scrolls to the selected box (`:207-215`). Lazy-loaded with an error fallback in `ReviewPane.tsx:48` and `:339`. |
| Image viewer | `src/v3-app/components/BboxOverlay.tsx:19-51` | Same row shape over an `<img>`. Its active box is internal state, not driven from outside. |

### 1.4 Spare matrix and item master

| Piece | Where | What it does |
|---|---|---|
| Gun row | `159:53-75` | `spare_matrix_rows`: `gun_no`, `bom_asset_id` (`:70`), `spare_values` (`:72`), a cell per category holding part numbers, one per line. |
| Gun to BOM link | `src/api/spare_matrix/[id].js:110-127`, `src/api/_lib/gun-asset-link.js:9-27` | On save, `gun_no` resolves to `bom_assets.id`, and the base revision wins. |
| Cell picker, BOM drawer | `spares.tsx:1097`, `spares.tsx:1559` | `SparePartPicker` and `GunBomDrawer` (the gun's BOM lines). |
| Part number compare | `src/api/_lib/line-compare.js:41` | `normPart`: uppercase, punctuation removed. |
| Supersession | `src/api/_lib/part-supersession.js:15-57` | `obsolete_parts` map and `resolveReplacement` to the active part. |
| Item master | `src/v3-app/screens/items.tsx:79`, `src/v3-app/components/ItemDetailDrawer.tsx:98`, `:291-298` | Deep link `#/items?q=<part_no>`. The drawer has tabs; none shows drawings. |

### 1.5 Excel BOM bulk upload (the model for the PDF flow)

`src/v3-app/screens/bom-import.tsx` takes many files and ZIPs (`:383-389`),
parses each in the browser, shows a queue with an editable gun number, and
imports one file per request (`:454`) with a progress bar. One request per
file is the pattern this design copies, because every API call runs through
`api/dispatch.js` with a 60 second limit (`vercel.json:8-9`).

### 1.6 RBAC and tenancy

- `resolveContext` refuses a user with no tenant (`src/api/_lib/auth.js:137-140`).
- `hasAction` returns true for an action that is not in `SERVER_ACTIONS`
  (`auth.js:295`). So an unregistered `requireAction` is open. Register every
  new action in `SERVER_ACTIONS` (`auth.js:213`) and in `ACTIONS`
  (`src/v3-app/lib/rbac.ts:111`).
- `drawing.download` is design, sales and admin (`auth.js:240`, `rbac.ts:137`).
- The API uses the service-role client, so RLS does not protect a route. The
  explicit `.eq("tenant_id", ctx.tenantId)` on each query is the guard. RLS is
  the backstop.

---

## 2. The flow

```text
 Spare matrix -> Drawings panel (existing)
   1. Drop many files (PDF, image, DXF, DWG, or a ZIP of them)
   2. Upload each file (documents.upload, scanned, deduped by hash)
   3. Stage: match each file to a gun                 [existing + title-block scan]
   4. Person corrects flagged rows, then commits       [existing + "replace revision"]
   5. Index each committed file, one request per file  [new, G-4]
        a. scan gate
        b. parts list + title block   -> assembly_bom extraction (existing)
        c. parts-list row boxes       -> line._evidence (existing)
        d. balloon boxes              -> text layer, else OCR, else vision
        e. link: balloon -> row -> part no -> BOM line / item master
        f. score; auto-accept clean links; rest to review
   6. Person reviews the flagged callouts on the drawing
 Find:
   spare-matrix cell / BOM line / item master row
     -> locate API -> drawing + page + boxes -> viewer highlights balloon and row
   click a balloon -> part card (part no, description, qty, spare cells, item)
```

---

## 3. Bulk upload and matching a file to a gun

### 3.1 Formats

| Format | Accepted today | Change | Highlight in v1 |
|---|---|---|---|
| PDF | yes (`eg_sheet`, `drawing_2d`) | none | yes |
| PNG, JPEG, TIFF, WebP | no (upload allows them, `upload.js:31-41`; the matcher does not) | add format `image` for `drawing_2d` | yes, through OCR (G-7) |
| DXF | yes, stored as format `dwg` | store as format `dxf` | no viewer. The parts list reads through the existing DXF path. Balloon positions come later (G-10). |
| DWG | yes | none | no. GD-11. |
| ZIP | no | unzip in the browser, as `bom-import.tsx:383-389` does | as its contents |

### 3.2 Signals, in order

1. **File name** (existing matcher, unchanged).
2. **Title block text scan** (new, free). For a PDF with a text layer, read
   the page text with `extractTextLayer` and search it for each candidate
   string: every `gun_no` of the matrix, and the `asset_code` and
   `drawing_no` of each gun's `bom_assets` row. Compare with `normGun`
   (`gun-drawing-match.js:32`) on whole tokens.
3. **Title block from the extractor** (after commit, at index). The LLM's
   `title_block.drawing_no` and `asset_code` confirm the gun.

### 3.3 Rules

| File name result | Next check | Result |
|---|---|---|
| one gun (`matched`, `matched_suffix`) | none at stage; the extracted title block at index | stays matched. At index, a title block that names a different gun sets `index_status = 'needs_review'`, reason `gun_mismatch`. The person reassigns it with the existing update route. |
| `unmatched` or `ambiguous` | text scan, on request | one gun: `matched`, `match_detail.source = 'title_block_text'` |
| `unmatched` or `ambiguous` | text scan, on request | several guns: `ambiguous`, candidates listed |
| `unmatched` or `ambiguous` | text scan, on request | no gun: stays as it is. The person picks the gun (as today). |

The person starts the text scan with **Read title blocks** on the review
list. It runs one request per file (`drawings/index` with
`mode: 'identify'`), so stage stays fast and every request stays inside the
60 second limit. A scanned file has no text layer, so its scan needs OCR of
page 1 (G-7).

### 3.4 Duplicates and revisions at upload

| Case | Today | Change |
|---|---|---|
| Same bytes as the committed file of the same gun and kind | a second `documents` row is avoided by the hash; the gun row stages as `duplicate` | `duplicate`, reason `same_file`. Discard only; there is nothing to replace. The same file on a different gun is allowed (one drawing for two guns, 5.5). |
| Same gun, a committed file exists, new bytes | `duplicate`, left staged (`commit.js:54-58`) | The review row offers two buttons: **Replace (new revision)** and **Discard**. Replace sets `match_status = 'new_revision'`. |
| Two files for one gun in one batch | `duplicate` (`gun-drawing-match.js:109-124`) | unchanged |
| One file holds several guns | not detected | The text scan or the index finds more than one gun's title block: `ambiguous` (at stage) or `needs_review` (at index), reason `multi_gun`. GD-6. |

Commit of a `new_revision` row: set the old committed row to
`status = 'superseded'`, then commit the new row with
`supersedes_id = old.id`. The unique index (`197:59-61`) only covers
`committed`, so the slot is free. If the second write fails, set the old row
back to `committed`. Section 7 covers what happens to the parts.

---

## 4. Indexing a drawing (extraction per page)

### 4.1 When and where it runs

- After commit. The panel runs one `POST /api/spare_matrix/drawings/index`
  request per committed file, with a progress bar, as the Excel import does
  (GD-8). A failed file keeps `index_status = 'failed'` with the reason, and
  **Re-index** retries it.
- Why not the background worker: its jobs write back to orders, and it has no
  `assembly_bom` writeback (`bom-from-drawing.tsx:146-151`). One request per
  file needs no new queue. A drawing over 40 pages is refused with reason
  `too_many_pages` (the extractor reads page 1 only above 40 pages,
  `extract.js:43`). A gun drawing that size is likely a multi-gun book (GD-6).
- **Scan gate.** Indexing feeds the bytes to parsers and LLMs, so the file
  must be scanned first. Refuse `quarantined`, `rejected`, `pending` and
  `unverified`, as `src/api/documents/ocr.js:40-45` does. The panel must stop
  passing `autoScan: false` (`GunDrawingsPanel.tsx:61-63`). That comment says
  drawings are not extract inputs. After this design they are.

### 4.2 Steps for one file

| Step | Text PDF | Scanned PDF or image | DXF |
|---|---|---|---|
| a. Text layer | `extractTextLayer` (free), plus the title-block scan of 3.2 to confirm the gun and catch a multi-gun file | status `image_only`; the scan uses the OCR text from step b | not run |
| b. Title block and parts list | `assembly_bom` extraction through `runExtractionPipeline` (`run.js:362`) with the document id; text mode, about half the cost of sending the PDF (`text_layer.js:10-12`) | same call; the pipeline runs its own OCR layer when the text layer is empty (`ocr_layer.js:1-16`) | the existing client reader (`dxf-assembly.ts`); no LLM |
| c. Parts-list row boxes | re-stamp the rows with `stampEvidenceOnLines` (`bbox-evidence.js:181`) over line boxes built from the G-2 items (below) | same, from OCR blocks | none in v1 |
| d. Balloon boxes | new item-level reader (4.3), free | OCR blocks, then vision if coverage is low (4.4) | later (G-10): INSERT and ATTRIB carry x and y |
| e. Link and score | section 5 | section 5 | section 5, without boxes |

Why step c does not reuse the run's own `_evidence`: the run stamps it from
`extractTextBlocks`, which is wrong on a rotated page (SF-1) and can merge a
row with distant text on the same baseline (SF-2). Then the parts-list
exclusion area of 4.3 would miss the table, and the table's own ITEM column
(which holds every balloon number) would be read as balloons. So G-4 groups
the G-2 items into line boxes: same baseline, and a gap between neighbours of
at most about 3 glyph heights. It passes them to `stampEvidenceOnLines` as a
`raw_pages` layer (the function accepts any layer of that shape). Found by
the G-3 build (#650).

The run id is stored on the drawing (`gun_drawings.extraction_run_id`). The
title block revision and drawing number are copied to
`gun_drawings.revision` and `drawing_no`.

### 4.3 Balloons from the text layer (free)

`extractTextBlocks` cannot be used as it is, for two reasons:

1. It merges all glyph runs on one baseline into one box across the page
   (`text_layer.js:294-327`). On a drawing, balloons at the same height on the
   left and right merge into one box.
2. It flips y with the rotated page height, but reads x and y from the
   unrotated text transform (`text_layer.js:297-323`, `:350-352`). On a page
   with `/Rotate 90` or `270`, the boxes do not line up. Drawings are often
   stored that way.

So G-2 adds `extractTextItems` next to it: one box per text item (no line
grouping), mapped through the page viewport so rotation is correct, with its
own cap. The PO path keeps `extractTextBlocks` unchanged (SF-1, SF-2).

The detector (G-3, pure) keeps an item as a balloon candidate when all hold:

- Its text, normalised (trim, uppercase, leading zeros removed), equals a
  `balloon_no` of the extracted parts list. The parts list is the dictionary,
  so the detector never invents a label.
- It is short (at most 4 characters).
- It is outside the parts-list area (the union of the row boxes from step c,
  plus a margin) and outside the title block area. G-4 (#651) does not
  locate the title block yet, so a sheet or revision number that equals a
  balloon label can show as a balloon. G-11's circle check removes it.
- Its glyph height is within 25 % of the most common candidate height on the
  page. Balloon text usually has one size. Dimension text often has another.

Coverage = located balloon labels / parts-list labels. If a drawing page
has a parts list but coverage is below 60 %, step d moves to OCR for that
page. CAD exports often draw SHX text as lines, so the text layer can hold
the parts list but no balloons.

A dimension value that equals a balloon label (a "25" dimension and balloon
25) passes these filters. A label seen 3 or more times on one page goes to
review. G-11 (later) adds the strong check: a circle path drawn around the
number, read from the PDF operator list.

### 4.4 Scanned pages, images, and the vision fallback

- **OCR (G-7).** Mistral OCR (`mistral.js:62`) returns blocks with boxes. Run
  it only on the pages that need it. The same detector runs on its blocks.
  Found by the G-7 build: the shared client asked for no blocks (Mistral
  returns them only with `include_blocks`, OCR 4 or newer) and read the wrong
  box keys. Drawing OCR now sends `include_blocks` with block confidences on
  the realtime endpoint, and reads `top_left_x` .. `bottom_right_y`. Blocks are
  paragraphs, so `drawing-ocr.js` splits each into word items with estimated
  boxes. The PO pipeline's own OCR request is unchanged.
- **Vision (G-8).** A new prompt asks a vision model for every balloon number
  on the page with a box. Off by default per tenant (GD-5). A vision box
  starts as `needs_review` unless the OCR text inside that box agrees. The box
  coordinates go through `normaliseBbox` (`bbox-evidence.js:60-74`).
  As built (`src/api/_lib/drawing-vision.js`): one Gemini call per page (a
  one-page PDF or the image), at most 4 pages, in parallel, each behind the
  `gemini` daily budget. The prompt lists the parts-list balloon numbers, and
  a box with any other label is dropped, as is a box wider or taller than 8 %
  of the page. The index route sends a page to vision only when the switch is
  on and the page is still under 60 % after OCR; vision adds only the labels
  the text layer and OCR missed. Both vision scores in 5.2 are under the 0.85
  auto line, so every vision box goes to review; agreement only raises the
  score from 0.60 to 0.80. `index_detail.vision` lists each call (page, model,
  boxes found, tokens, cost), and the cost is in `index_detail.cost_usd`. The
  cost is the `cost_guard` estimate per call; the tokens are kept so the real
  cost can be worked out.
- **Golden set and the switch (G-8).** The repo is public, so the golden set
  is the tenant's own reviewed balloons, not files in the repo. Truth: the
  confirmed balloon callouts of a file, manual boxes included, except confirmed
  vision boxes (vision would be measured against itself). Known wrong spots:
  rejected callouts. **Measure vision** on the Drawings panel (admin) runs the
  vision call on each file's reviewed pages and stores the counts in
  `gun_drawings.vision_eval`: a box on a reviewed balloon is a true positive; a
  box with a reviewed label that hits no reviewed balloon, a second box on one
  balloon, or a box on a rejected spot is a false positive; a box with a label
  nobody reviewed on that page is not scored. Precision is tp / (tp + fp) and
  recall is tp / truths. **Turn on** needs a measurement of at least 30 reviewed
  balloons; the admin reads the numbers and decides. Two limits: a true repeat
  of a reviewed label that nobody confirmed counts as a false positive, so
  precision is a floor; and balloons confirmed from the text layer are the
  easy ones, so manual boxes on missed balloons make the best truth.

### 4.5 What each provider costs, and when it runs

Prices are the repo's own estimates in `src/api/_lib/cost_guard.js:58-78`
(overridable with `COST_USD_*`). They are tuned for a short PO, so G-4 and
G-8 must record the real cost per drawing in `gun_drawings.index_detail`.

| Provider | Used for | When | Estimated cost |
|---|---|---|---|
| unpdf text layer | text, title-block scan, balloon items | every PDF | $0 |
| Claude (`assembly_bom`) | title block and parts list | once per file | $0.022 a call by default (`cost_guard.js:59`); more when a scanned PDF goes as bytes |
| Gemini 3 Flash | `assembly_bom` (GD-9), vision balloons (G-8) | only if enabled | $0.0035 a call by default (`:63-64`); a full drawing image costs more |
| Mistral OCR | scanned pages, images | only pages with no usable text or low balloon coverage | $0.001 a page batch, about $0.002 realtime (`:70-74`) |
| DXF reader | DXF parts list | DXF files | $0 (browser) |

The per-run cap (`run-cost.js:36`, $1.00 default, tenant
`docai_per_extraction_cost_cap_usd`) bounds one file. A typical text PDF gun
drawing should cost about one Claude call. A two-page scan adds about $0.004
of OCR. Measure before quoting a figure to a customer.

---

## 5. Linking and scoring

### 5.1 The chain

```text
balloon callout (page, box, label "12")
  -> parts-list row with balloon_no "12"          (same drawing)
  -> part_number on that row
  -> BOM line of this gun (bom_lines, asset_id = gun's bom_asset_id)
  -> item_master.part_no, following supersession
  -> spare-matrix cells that hold the part (normPart)
```

The spare-matrix link needs no stored join: a cell holds part numbers
(`159:72`), and the callout stores `part_key = normPart(part_no)`
(`line-compare.js:41`). The item master link is the same key. This avoids a
link to `bom_lines.id`, which changes on every re-import
(`bom-import-core.js:86`).

### 5.2 Scores

Each callout gets two numbers.

**Detect score** (is this really balloon "12"):

| Source | Score |
|---|---|
| Text layer, passes all filters in 4.3 | 0.90 |
| Text layer, plus a circle around it (G-11) | 1.00 |
| OCR block | 0.9 times the OCR confidence |
| Vision box, OCR text agrees | 0.80 |
| Vision box alone | 0.60 |
| Manual box drawn by a person | 1.00 |

**Match score** (is the part right):

| Rule | Score |
|---|---|
| The gun's BOM has a line with the same `balloon_no` and the same part (`normPart`) | 1.00 |
| The BOM has the part, under a different balloon number | 0.90 |
| The part reaches a BOM part through supersession (`resolveReplacement`) | 0.80 |
| The gun has no BOM, and the part is in `item_master` | 0.70 |
| The BOM has the balloon number with a different part | 0.40, conflict |
| The parts-list row has no part number, or no row has this balloon | 0.00 |

`link_score = min(detect, match)`.

### 5.3 What happens to each band

| Band | `link_status` | Highlight shown | Person action |
|---|---|---|---|
| link_score >= 0.85, no conflict, label not repeated 3+ times | `auto` | yes | none; can reject |
| 0.50 to 0.85, or any conflict | `needs_review` | not by default (GD-1) | confirm, pick another part, or reject |
| below 0.50 | `unlinked` | no | assign a part, or reject |
| parts-list row with no balloon found | row kept, marked `not_located` in `link_detail` | the row only | draw a box on the drawing (manual) |

### 5.4 Where low-confidence links go

They stay on the drawing. There is no global queue in v1 (the work layer,
migrations 252 to 263, is designed only). The drawing gets
`index_status = 'needs_review'` and a count. The Drawings panel shows a
**Needs review (n)** chip per gun and sorts those guns first. The review is
one screen: the drawing with every callout colour-coded and a side list. The
person clicks a callout and confirms, changes the part (picker from the gun's
BOM, like `SparePartPicker`), rejects it, or draws a box. **Confirm all auto**
confirms a sheet in one click. A confirmation records `confirmed_by`
(`ctx.user.id`) and `confirmed_at`.

### 5.5 One file used by two guns

Callouts belong to the file (`document_id`), because the upload dedupes by
hash. When a second gun uses the same file, the index runs the BOM check
against that gun too. The lower match score wins.

---

## 6. Storage

### 6.1 Migration 275: extend `gun_drawings`

```sql
-- 275_gun_drawings_index.sql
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
alter table gun_drawings add column if not exists index_status text not null default 'not_indexed'
  check (index_status in ('not_indexed', 'indexing', 'indexed', 'needs_review', 'failed', 'unsupported'));
alter table gun_drawings add column if not exists index_detail jsonb not null default '{}'::jsonb;
  -- { coverage, cost_usd, sources, reasons[], revision_diff }
alter table gun_drawings add column if not exists indexed_at timestamptz;

create index if not exists gun_drawings_asset_idx
  on gun_drawings (tenant_id, bom_asset_id) where status = 'committed';

-- .dxf files were stored as format 'dwg' (gun-drawing-match.js:12).
update gun_drawings set format = 'dxf'
  where format = 'dwg' and original_filename ilike '%.dxf';
```

The constraint names are the Postgres defaults for the inline checks in
`197:27-45`. G-1 must confirm them on the live database before it applies.
Until 275 is applied, stage keeps a batch working: DXF stores as `dwg` and an
image stages as `wrong_type`. Replace and supersede refuse with a clear
message. `bom_asset_id` is copied from `spare_matrix_rows.bom_asset_id` at commit, so
the item master can find a drawing without going through a matrix.

### 6.2 Migration 276: `drawing_callouts` (new)

```sql
-- 276_drawing_callouts.sql
create table if not exists drawing_callouts (
  id uuid primary key default uuid_generate_v4(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  document_id uuid not null references documents(id) on delete cascade,
  page_no int,                -- null for a parts-list row that was not located
  kind text not null check (kind in ('balloon', 'parts_list_row')),
  label text,                 -- normalised balloon / item no
  label_raw text,
  -- Same shape as evidence.bbox and EvidenceBbox.bbox, so both viewers
  -- render it unchanged: { x0, y0, x1, y1, page_width, page_height },
  -- top-left origin, page units, rotation already applied.
  bbox jsonb,
  part_no text,
  part_key text,              -- normPart(part_no), line-compare.js:41
  description text,
  qty numeric,
  source text not null check (source in ('text_layer', 'ocr', 'vision', 'dxf', 'manual')),
  detect_score numeric(4, 3),
  match_score numeric(4, 3),
  link_score numeric(4, 3),
  link_status text not null default 'needs_review'
    check (link_status in ('auto', 'needs_review', 'confirmed', 'rejected', 'unlinked')),
  link_detail jsonb not null default '{}'::jsonb,
    -- { rule, bom_asset_id, superseded_to, conflict, not_located, carried_from }
  confirmed_by uuid,          -- ctx.user.id, no auth.users FK (159:19-20)
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists drawing_callouts_part_idx on drawing_callouts (tenant_id, part_key);
create index if not exists drawing_callouts_doc_idx on drawing_callouts (tenant_id, document_id, page_no);
-- RLS: the two tenant policies of 197:63-70, plus the updated_at trigger.
```

### 6.3 Migration 277: vision switch

```sql
-- 277_drawing_vision_flag.sql
alter table tenant_settings add column if not exists drawing_vision_enabled boolean not null default false;
alter table gun_drawings add column if not exists vision_eval jsonb;
```

Ships with G-8 only. `vision_eval` holds the last measurement of one drawing
(4.4): `{ tp, fp, unscored, truths, pages, model, cost_usd, measured_at }`. A
re-index does not touch it.

### 6.4 Reused, not changed

`documents` (file and hash), `extraction_runs` (title block and parts list,
with `_evidence`), `extraction_text_layer` and `extraction_ocr_layer` (caches),
`bom_assets`, `bom_lines.balloon_no`, `item_master`, `obsolete_parts`,
`spare_matrix_rows`.

The `evidence` table (`001_init.sql:210-224`) also has a page and a box, but
it is built around an order's `field_path` and has no part, score or review
state. A second table is clearer than overloading it.

### 6.5 Re-index rule

A re-index replaces callouts with `link_status` in `auto`, `needs_review`,
`unlinked`. It keeps `confirmed`, `rejected` and every `manual` callout.

---

## 7. Revisions

1. **A new revision.** Commit of a `new_revision` row supersedes the old row
   (3.4). The viewer opens the committed revision and shows "Revision B,
   replaces A" with a link to the old file. Old callouts stay, keyed to the
   old document, for history.
2. **Parts that move.** After the new revision is indexed, compare its
   callouts with the old revision's, by `part_key`:

   | Change | Rule | Result |
   |---|---|---|
   | Added | part only in the new revision | listed |
   | Removed | part only in the old revision | listed; spare-matrix cells that still hold it get a warning |
   | Renumbered | same part, different balloon number | listed |
   | Moved | same part and balloon, box centre moved more than 5 % of the page | listed |
   | Quantity changed | same part, different qty | listed |

   The diff goes to `index_detail.revision_diff` and to `recordAudit`.
3. **Carry over confirmations.** A new callout with the same `part_key` and
   label as a `confirmed` callout in the old revision starts as `confirmed`,
   with `link_detail.carried_from`. A moved one does not carry over.
4. **Drawing revision against BOM revision.** If the title block revision
   differs from `bom_assets.revision`, the review shows both, and the
   parts-list difference from `computeDiff` (`bom-ingest.js`). The design
   never writes the drawing's parts list over an Excel BOM (GD-3).
5. **The gun link prefers the base BOM revision** (`gun-asset-link.js:9-27`).
   That rule stays. The drawing carries its own revision.

As built (G-9, `src/api/_lib/drawing-revisions.js`, wired into the index
route):

- The diff runs on every index of a row with `supersedes_id`. Parts come
  from the parts-list rows; a rejected callout is not part of either
  revision. "Moved" needs both: an old balloon's spot is empty in the new
  revision, and the same part and label are at a new spot. A balloon added
  beside the old one is not a move. A box with no page size is never "moved".
- Carry-over sets `link_detail.carried_from` to the old callout's id and
  leaves `confirmed_by` empty, because no person confirmed the new callout.
  The diff counts the carried confirmations (`carried`).
- The spare-matrix warning: the matrix screen reads the committed drawings'
  `revision_diff.removed` and marks a cell that still holds a removed part
  (amber border, the reason in the tooltip). Removing the part from the cell
  clears the warning.
- The BOM check compares part keys (`normPart`). A quantity missing on either
  side is not a difference. It runs on every index, not only on a new
  revision, and it is not a review reason: a reason would keep the drawing
  in review after every callout is decided.
- The viewer gets `revision` from the callouts route: the revision, the row it
  replaced (with **Open the old file**; the download route serves a
  superseded row), the diff and the BOM check.

---

## 8. Viewer

### 8.1 Component

`DrawingViewer` (new, modal): it gets a signed URL from the existing
`drawings/download` (so `drawing.download` gates it, `download.js:27`), and the
callouts from `drawings/callouts`.

- PDF: lazy `PdfPagePreview` inside `ReviewPaneSelectionProvider` and the
  same error fallback as `ReviewPane.tsx:339`. Callouts pass as
  `evidenceRows` with no mapping, because `bbox` already has the
  `EvidenceBbox` shape. `field_path = "part:" + part_key`, so the balloon(s)
  and the parts-list row of one part share a path and light up together
  (`PdfPagePreview.tsx:400` marks every rect whose path equals the
  selection).
- Image: `BboxOverlay`. G-5 adds a `selectedId` prop, because its active box
  is internal state today.
- DXF, DWG, STEP: no viewer. Download only.

Two small changes in `PdfPagePreview`:

1. The scroll effect runs only when the selection changes (`:207-215`). On
   open, the target page may not be painted yet. Run the same scroll once
   after the page that holds the target renders.
2. Optional `onSelect` callback, so the viewer's side panel can react to a
   click on a box.

### 8.2 Part to drawing

| Entry point | Where | Call |
|---|---|---|
| Spare-matrix cell | a **Show on drawing** item next to the cell picker (`spares.tsx:1097`) | `locate?row_id=&part_no=` for each part in the cell |
| Gun BOM line | an icon on each line with a balloon in `GunBomDrawer` (`spares.tsx:1559`) | `locate?bom_asset_id=&part_no=` |
| Item master row | a new **Drawings** tab in `ItemDetailDrawer` (`:291-298`) | `locate?part_no=`: every gun drawing that shows the part, with gun, revision, page, balloon |
| Drawings panel | **Open** on each stored drawing | the viewer with no selection |

The viewer opens at the page of the first balloon, selects the part, and
lists all its callouts (a part can have several balloons, and the parts-list
row). A cell with two part numbers shows both, with a switch.

### 8.3 Drawing to part (reverse)

A click on a balloon selects its part. The side panel shows the part number,
description, quantity, item master link (`#/items?q=`, `items.tsx:79`), and
the spare-matrix categories whose cells hold the part for this gun. A click on
a parts-list row does the same.

### 8.4 Review mode

The same viewer, opened from **Review**, shows every callout with a colour
per `link_status` and the side list from 5.4. Review actions need
`drawing.index`.

---

## 9. API, tenancy and RBAC

All routes go in `src/api/router.js` above the dynamic `/spare_matrix/<id>`
route (`router.js:1138-1140`), and in `anvil-client.js` under
`spareMatrix.drawings` (`:1656-1663`).

| Route | Verb | Gate | Tenancy |
|---|---|---|---|
| `POST /api/spare_matrix/drawings/index` `{ id, mode: 'identify' \| 'full' }` | write | `requireAction(ctx, "drawing.index")` | read the `gun_drawings` row with `tenant_id`; 404 if absent; read the `documents` row with `tenant_id` (as `download.js:45-46`); scan gate; every insert carries `ctx.tenantId` |
| `GET /api/spare_matrix/drawings/callouts?drawing_id=` | read | `requirePermission(ctx, "read")` | parent row by `tenant_id` first, then callouts by `tenant_id` and `document_id`; G-9 adds `revision` (the replaced row read by `tenant_id`) |
| `POST /api/spare_matrix/drawings/callouts/update` `{ id, link_status?, part_no?, bbox? }` and create (manual box) | write | `drawing.index` | load the callout by `tenant_id` and `id`; 404 if absent; update with both filters |
| `GET /api/spare_matrix/drawings/locate?part_no=&row_id=\|bom_asset_id=` | read | `read` | callouts by `tenant_id` and `part_key`, joined to committed `gun_drawings` by `tenant_id`; only `auto` and `confirmed` unless `include_unconfirmed=1` |
| `GET /api/spare_matrix/drawings/vision` | read | `read` | the switch from `tenant_settings` and the golden set from `drawing_callouts` and `gun_drawings`, each by `tenant_id` |
| `POST /api/spare_matrix/drawings/vision` `{ id }` (measure) or `{ enabled }` (switch) | admin | `requirePermission(ctx, "admin")` | the drawing, its document and its callouts by `tenant_id`; scan gate; the switch upserts the caller's own `tenant_settings` row |
| existing `stage`, `update`, `commit` | write | unchanged | unchanged; `commit` gains the supersede step |

New action, in both lists in the same PR (G-4):

```js
// auth.js SERVER_ACTIONS and rbac.ts ACTIONS
"drawing.index": design_engineer, design_manager, admin   // GD-4
```

Every route uses `resolveContext` (403 with no tenant, `auth.js:137-140`) and
filters every query on `ctx.tenantId`. No route takes a tenant id from the
body or the query string. Audit: `recordAudit` on index, review actions,
supersede, with `ctx.user.id` as the actor.

---

## 10. PR breakdown

Small PRs, in order. Each ships its caller and its tests.

| PR | What | Migration | Depends on |
|---|---|---|---|
| G-1 | Formats and revisions at upload: `dxf` and `image` formats, images and ZIP in the panel, `autoScan` on, `same_file` duplicate, **Replace (new revision)** on a duplicate row, supersede on commit, copy `bom_asset_id` at commit | 275 | none |
| G-2 | `extractTextItems` in `text_layer.js`: one box per text item, rotation-correct, own cap; tests with a rotated fixture | none | none |
| G-3 | `src/api/_lib/drawing-callouts.js` (pure): balloon detector (4.3), linker and scores (5.2, 5.3); tests | none | none |
| G-4 | `drawings/index` route (text PDFs): scan gate, `assembly_bom` run, row boxes from G-2 line groups (4.2 c), balloons, links (pass `pages` to `linkCallouts`), `index_status`; `mode: 'identify'` and **Read title blocks** for unmatched files; `drawing.index` in both lists; `drawings/callouts` read route; panel runs index after commit with a progress bar | 276 | G-1, G-2, G-3 |
| G-5 | `DrawingViewer` and review mode: `PdfPagePreview` scroll fix and `onSelect`, `BboxOverlay` `selectedId`, `callouts/update` (confirm, reassign, reject, manual box) | none | G-4 |
| G-6 | Find: `drawings/locate`, **Show on drawing** in the spare matrix and `GunBomDrawer`, **Drawings** tab in `ItemDetailDrawer` | none | G-5 |
| G-7 | Scanned PDFs and images: OCR on the pages that need it, same detector, cost in `index_detail`; **Read title blocks** through OCR of page 1 | none | G-4 |
| G-8 | Vision fallback behind `drawing_vision_enabled`, with a golden set of drawings with hand-placed boxes; turn on per tenant only after precision and recall are measured | 277 | G-7 |
| G-9 | Revisions: callout diff, carry-over of confirmations, drawing-vs-BOM comparison panel | none | G-4 |
| G-10 | (later) DXF balloons from INSERT and ATTRIB positions | none | G-4 |
| G-11 | (later) circle check from the PDF operator list, to raise the detect score | none | G-3 |

G-2 and G-3 are pure and can run in parallel with G-1. G-1 to G-6 give the
full feature for text PDFs.

---

## 11. Owner decisions

All twelve were accepted as the recommended default on 2026-12-08. The
build follows this table.

| ID | Decision | Accepted |
|---|---|---|
| GD-1 | Show unconfirmed links? | No. Show `auto` and `confirmed` only. A **Show unconfirmed** switch draws `needs_review` with a dashed outline and the word "unconfirmed". |
| GD-2 | Auto-accept threshold | 0.85 with no conflict. Raise it if the golden set shows wrong auto links. |
| GD-3 | The drawing's parts list differs from the gun's Excel BOM | Flag only. Never overwrite the Excel BOM. If the gun has no BOM, offer **Create BOM from this drawing** through the existing `/bom/from-drawing` path. |
| GD-4 | Who indexes and confirms (`drawing.index`) | design_engineer, design_manager, admin. Sales roles view only. |
| GD-5 | Vision fallback | Off per tenant until G-8 measures it. |
| GD-6 | One file with several guns | Flag `multi_gun` and ask for a split. Page-range assignment is later. |
| GD-7 | Upload drawings without a spare matrix (from the BOM side) | No in v1. The item master still finds them through `part_key` and `bom_asset_id`. |
| GD-8 | Index automatically after commit? | Yes, in the panel, one request per file, with a progress bar. |
| GD-9 | Route `assembly_bom` to Gemini as well (cheaper) | No. Keep Claude only (`index.js:127`) until a golden set shows parity. The Claude and Gemini prompts have drifted apart before. |
| GD-10 | Show the highlight in the customer portal | No. The portal lists committed drawings (`src/api/portal/view.js:144`); it stays as it is. |
| GD-11 | DWG | Ask for a PDF or DXF export. No server converter. |
| GD-12 | New revision | An explicit **Replace (new revision)** on the duplicate row. Never supersede automatically. |

---

## 12. Out of scope

- The customer portal (GD-10).
- 3D files (STEP) and links.
- Drill-down from a sub-assembly balloon to that sub-assembly's own drawing.
- DWG parsing (GD-11).
- Markup, comments or edits on the drawing.
- Ordering from the drawing (add to quote).
- Creating item master rows from a drawing outside the existing
  `/bom/from-drawing` commit.
- The approval workflow for drawings (`approval_status` stays a provision).

---

## 13. Side findings (verified, not fixed here)

| ID | Finding | Where | Effect |
|---|---|---|---|
| SF-1 | Text boxes use the unrotated text transform with the rotated page size. | `text_layer.js:297-323`, `:350-352` | On a PDF page with `/Rotate 90` or `270`, the SO evidence highlight lands in the wrong place. |
| SF-2 | Text boxes merge everything on one baseline across the page. | `text_layer.js:294-327` | A highlight can span the full page width when unrelated text shares the row's height. |
| SF-3 | `bom/assets?asset_code=` reads one row with `maybeSingle()`. | `src/api/bom/assets.js:26-27` | Two revisions of one asset make the read fail, so `GunBomDrawer` shows nothing. This matters once drawings bring revisions. |
| SF-4 | Drawings upload with `autoScan: false`. | `GunDrawingsPanel.tsx:61-63` | Safe today. Not safe once drawings are parsed. G-1 fixes it. |
| SF-5 | An unregistered action passes `hasAction`. | `auth.js:295` | By design. A new `requireAction` that is not registered is open. |
| SF-6 | `assembly_bom` has a Gemini prompt and schema that the kind never routes to. | `gemini.js:167`, `:387`; `index.js:127` | Unused code that can drift. GD-9 decides. |
