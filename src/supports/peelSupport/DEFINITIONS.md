# Peel-aware supports — shared definitions

The planner (`src/supports/peelSupport/*`, except `checker/`) and the checker
(`src/supports/peelSupport/checker/`) implement these **independently**. The
checker imports only `layerStack.ts` (the input raster and its geometry helpers),
`params.ts` (parameters and the formulas in "Parameters") and `fixtures.ts` (test
input); never `layerGraph.ts`, `surfaceRaster.ts`, the passes or the planner.
Source of the rules: `dragonfruit-patch/SUPPORT-OVERVIEW.md` §§1–6 in the
3d-printing repo; where this file is more specific, this file wins.

Units: mm, mm², N, N/mm², degrees. World Z up, plate at Z = 0.

## Parameters

`params.ts`: `PeelSupportParams`, `normalizePeelSupportParams`, `peelPressure(p)`
(= `p_ref × clamp(lift / ref_lift, 0.5, 2)`), `coverageRadius(p, dz)` (piecewise
linear through the `coverageCurve` pairs (r, dz), flat past the last pair),
`spreadReach(p, α)` (rule (i); the checker computes its own).
`partGreenStrengthNPerMm2` = green strength (N/mm²). `safety_factor` =
`safetyFactors[holdLevel]` (light / medium / heavy).

Support styles (`STYLE_SPECS`): fine / standard / thick = the app's factory sizing
bands detail / structure / anchor; built contact d_style = 0.24 / 0.30 / 0.42 mm
(measured: the app builds every contact ≥ 0.3 × its shaft). Tip capacity of a tip of
built contact d: `cap(d) = p_ref × hold_area(d)`; `hold_area(d)` = `tipHoldAreaMm2[s]`
when |d − d_s| ≤ 0.02 mm for a style s, else `tipHoldAreaMm2[n] × (d / d_n)²` with n
the style whose d_n is nearest d (ties → the smaller style). `tip_strength(d) =
cap(d) / (π(d/2)²)`. The planner (`params.ts` `tipCapacity`, `tipStrength`) and the
checker (`checkerTipCapacity`, `checkerTipStrength`, its own code) compute these
separately.

Planner sizes: a new tip takes the run's style; a sub-pixel mesh minimum, or an
island whose first-layer region spans less than d_style (feret of its pixel centres +
one pixel), takes the next finer style (none finer than fine). Step-up (P5–P7 out of
candidates): one style up, to the first style whose d_s > d + 0.02; nothing above
thick. After the finishing passes the planner reads back every contact's built
diameter (and drops culled / adds re-placed columns) and reruns the force passes on
them, within `maxRounds`.

## Inputs

- **Mesh**: world-space triangle soup, `Float32Array`, 9 floats per triangle.
  Triangle normal `n = (v1 − v0) × (v2 − v0)` (vertex winding, outward).
- **Layer stack** (`layerStack.ts` `LayerStack`): solid pixels per layer as runs.
  Layer k samples z_mid(k) = zBase + (k + 0.5)·h. Slab S(k) = [zBase + (k − 0.5)h,
  zBase + (k + 0.5)h). `layerOfZ(z)` = clamp(floor((z − zBase)/h + 0.5), 0, L−1).
  Pixel (col, row) centre: x = originX + (col + 0.5)·px, y = originYMax − (row + 0.5)·px.
  `onPlate` = zBase ≤ h/2.
- **Tips**: `{ id, x, y, z, contactDiameterMm, grounded }`. `grounded` = false for a
  tip whose column ends on the model (twig, stick): it counts for rules (a)–(d) but
  never as a force anchor in (e)–(g).

## Regions, parents, bodies

- **Region**: 8-connected component of solid pixels in one layer.
- **Parent**: region q of layer k−1 is a parent of region r of layer k when a pixel
  of r has a solid pixel of q in its 3×3 neighbourhood (Chebyshev distance ≤ 1).
- **Plate region**: a layer-0 region when `onPlate`. Plate regions are anchors.
- **Island region**: a region with no parent that is not a plate region (layer 0
  when not `onPlate` is all islands).
- **Body at layer k**: connected component of the graph whose nodes are the regions
  of layers 0..k and whose edges are parent links. Bodies only merge as k grows.
- **Speck**: an island region r of layer k with px² × pixels ≤ `SPECK_ISLAND_MAX_MM2`
  (0.1 mm², + 1e-9) whose body at layer k+1 also holds another region of layer k that
  has a parent or a grounded tip attached to it at layer k (links may chain through layers
  k and k+1). Never in the last layer, for untipped islands that join only each other, or
  for a start that grows on its own. A speck still gets a tip if one can be placed; it is
  never a failure of (a), (d), (e), (f) or (i) at layer k (planner: no "cannot be made
  safe" entry). Not the 0.2 mm² stretch limit of rule (i).

## Surface and fresh pixels

- **Down-facing triangle**: n_z < 0; angle from level α = acos(−n_z/|n|).
- **Surface pixel of layer k**: a pixel centre covered by the XY projection of the
  part of a down-facing triangle with z in S(k) (layer 0: z < S(0) upper bound;
  last layer: z ≥ its lower bound). Value: the triangle's plane z at the centre
  (lowest if several), and its α.
- **Fresh pixel of layer k**: (1) every pixel of an island region; plus (2) every
  surface pixel with α < self_support_angle whose pixel is solid in layer k.
  When `onPlate`, layer 0 has no fresh pixels.
  (The overview's "rim" class is exactly the down-facing surface steeper than the
  self-support angle: it is not fresh, it still counts in area.)
- **Supported pixel of layer k**: solid in layer k and not fresh.
- **Patch**: 8-connected component of fresh pixels of one layer.

## Patch classes

- **island patch**: its pixels belong to an island region.
- **Contact stretches** of a non-island patch: the 8-connected components of the
  set {supported pixels of layer k that are 8-adjacent to a patch pixel}.
- 0 stretches → treated as an island patch.
- 1 stretch → **cantilever**.
- ≥ 2 stretches → span = the largest, over pairs of stretches, of the shortest
  geodesic distance between them through patch pixels (8-connected steps of px or
  √2·px; the path may start and end on stretch pixels). span ≥ min_bridge_span →
  **bridge**; else **short gap**. Short gaps need no tip of their own and are
  skipped by (b), (c) and (d); they count in area.

## Tips on the layer graph

- **Attach layer and region**: k0 = layerOfZ(z_tip). For k = k0, k0+1, … up to
  k0 + ceil(1.0/h): if a solid pixel lies within Chebyshev distance 1 of the tip's
  pixel (colOfX, rowOfY), the tip attaches at layer k to the region of the solid
  pixel nearest the tip XY (ties: smallest row, then col). None found →
  **unattached** (reported, holds nothing, covers nothing).
- **Tip pixels**: pixels of the attach layer whose centre is within d/2 + px/2 of
  the tip XY, plus the tip's own pixel.
- A tip's body at layer k ≥ attach layer = the body containing its region.

## Overhang depth D (rule 3, and the bridge gap rule)

Computed layer by layer from layer 0 up. Every solid pixel q of layer k carries
(D, age); N_heal = ceil(1.0 / h) layers (1 mm of material makes a part stiff: a
ledge growing off older material is measured from that material).

1. Not fresh: p* = the solid pixel of layer k−1 within Chebyshev 1 of q with the
   smallest D (ties: smallest age, then smallest pixel index); if none, the same
   within Chebyshev 2. D(q) = D(p*), age(q) = age(p*) + 1, and D(q) = 0 when
   age(q) > N_heal. No p* (or k = 0): D = 0.
2. Tip pixels of tips attached at layer k: D = 0, age 0.
3. Fresh: D(q) = min over seeds s of D(s) + geodesic length from s to q through
   fresh pixels (8-connected, steps px / √2·px), age 0. Seeds: supported pixels
   (with their D from step 1) and tip pixels (D = 0). A fresh pixel no seed
   reaches: D = +∞ (also healed to 0 after N_heal layers by step 1).

## Rules (checker letters)

- **(a) Islands**: every island region has a tip attached to it (attach layer =
  the region's layer), or a tip with contact z in [z_mid(k) − h/2 − 1.0, z_mid(k)]
  within XY distance px of a pixel of the region (a spike's apex below its first
  rasterized layer). Also every **sub-pixel minimum** — a mesh vertex lower than
  all its edge-neighbours by > 1e-4 mm (vertices welded at 1e-4 mm) with no solid
  pixel within Chebyshev 1 of its pixel at layerOfZ(z_v) — has a tip within 0.3 mm
  (3D) of it. A vertex whose summed face normal (un-normalised cross products, i.e.
  area-weighted) has z > 0 is a dimple floor (solid below) and no minimum. A
  sub-pixel minimum is a speck (area 0) when at layer k+1 a solid pixel within
  Chebyshev 1 of its pixel belongs to a region with a parent (none past the last
  layer). Neither a speck region nor a speck minimum needs a tip. Violation location:
  region centroid / vertex.
- **(b) Bridges**: for each bridge patch take the pair of stretches A, B that
  defines its span; g_A, g_B = geodesic distance from A, B through the patch.
  (b1) some tip attached at this layer has a tip pixel in the patch with
  |g_A − g_B| ≤ 1.0 mm (mid-span; for a level bridge its lowest point);
  (b2) every patch pixel has D ≤ max_bridge_span / 2.
- **(c) Cantilevers**: every pixel of a cantilever patch has D ≤ max_overhang.
- **(d) Coverage**: every fresh pixel q of layer k (island, bridge, cantilever
  patches) has a tip t of the same body at layer k, attached at layer k_t ≤ k,
  with XY distance(q, t) ≤ coverageRadius(z_mid(k) − z_mid(k_t)). Fresh pixels of a
  speck at its layer are exempt.
- **Load of body B at layer k**: A_solid = px² × (pixels of B's layer-k regions);
  A_void = px² × (pixels of sealed holes whose surrounding region is one of B's
  layer-k regions); F = peelPressure × (A_solid + suction_void_factor × A_void);
  F_design = safety_factor × F; load point = centroid of B's layer-k solid pixels
  and sealed-hole pixels, hole pixels weighted by suction_void_factor.
- **Anchors of B at layer k**: grounded tips attached to B at layers ≤ k
  (a = π(d/2)², j = a²/(4π), at the tip XY, limit tip_strength(d)) and, when
  `onPlate`, every pixel of B's plate regions (a = px², j = a²/12, at the pixel
  centre, limit green strength).
- **(e) Capacity margin** = (Σ cap(d) over B's grounded tips + green ×
  plate-region area of B) / F_design; violation when < 1. No anchors → 0.
- **(f) Balance margin** = 1 / max u_i, per overview §3 P6 exactly: A = Σa,
  centroid (X̄, Ȳ), x_i, y_i, I_xx = Σ(a·y² + j), I_yy = Σ(a·x² + j), I_xy = Σ a·x·y,
  D = I_xx·I_yy − I_xy², e = load point − centroid, β = F(e_x·I_xx − e_y·I_xy)/D,
  γ = F(e_y·I_yy − e_x·I_xy)/D with F = F_design, σ_i = F/A + β·x_i + γ·y_i; tips:
  σ_peak = σ_i + (d/2)·√(β² + γ²), u = σ_peak / tip_strength(d); pixels: u = σ_i /
  green. Only u > 0 counts (compression never limits); no positive u → margin ∞.
  Violation when < 1. No anchors → 0.
  (e), (f): a speck's body at its own layer k is exempt and left out of the layer's and
  the minimum margins; its F still counts in the layer's pull.
- **(g) Neck margin**: Anc = regions of B in layers < k reachable from B's layer-k
  regions by following parent links downward only. A_anc(j) = px² × pixels of Anc
  regions in layer j. j_low = the lowest layer holding an Anc region. Cut layers:
  j_low < j ≤ k−1 with A_anc(j) ≤ A_anc(j−1) and A_anc(j) ≤ A_anc(j+1)
  (A_anc(k) = B's layer-k area). Layers where the body does not exist yet are
  never cuts (that holding is rule (e)). Cut capacity(j) = green ×
  A_anc(j) + Σ tipCapacity of grounded tips attached to Anc regions of layers > j
  or to B's layer-k regions. Neck margin = min over cuts of capacity / F_design
  (no cut → ∞). Violation when < 1.
- **(h) Suction cups**: a **hole** of layer k = 4-connected component of non-solid
  pixels that touches neither the first/last row nor the first/last column.
  Sealed: layer 0 → sealed iff `onPlate`; else the hole is sealed iff every
  4-connected non-solid component of layer k−1 that shares a pixel with it is a
  sealed hole (none sharing → sealed: a floor). A sealed hole is reported (chain
  of sealed holes linked through shared pixels across layers = one cup: first and
  last layer, max area, its centroid) with "add a vent hole ≥ 2.5–3.5 mm"; a cup on
  one layer of at most `SPECK_ISLAND_MAX_MM2` (a pinhole) stays in the report, and the
  summary folds all pinholes into one note. Not a violation by itself; its area is in
  the load.
- **(i) Even spread**: every **underside pixel** of layer k — a surface pixel with
  α < spread_angle, solid in layer k and not solid in layer k−1 (solid below = a face
  inside overlapping solids) — has, within reach(α) = spread_radius[holdLevel] /
  √(max(0.05, cos α)) mm in 3D of its surface point, a tip of the same body attached at a
  layer ≤ k, or (when `onPlate`) a solid pixel of layer 0 (at zBase). `onPlate` layer 0
  has none. The checker allows one px more (a tip sits on a pixel centre), joins failures
  of one body up to 0.5 mm of layers apart into one stretch, and drops stretches under
  0.2 mm² in all (small stretches; rule (a) covers them) and underside pixels of a speck
  at its own layer. A warning in its own list (`uneven`):
  it never clears `ok`. The planner counts a spot no column can reach as refused and
  goes on; it is not listed under "cannot be made safe".
- **(j) Stems in the part**: the stems are the straight round bars a support is built of
  (`clearance.ts` `supportElements`: root cone, shaft segments, contact cones as drawn and
  as the slicer builds them, braces at the mean of their host shafts). Checked on the
  layer raster: at every layer a stem crosses, no solid pixel lies within its radius − px
  of its axis, except within 0.6 mm + px of that support's own contacts. One violation
  per support. The planner's gate is separate and stricter: exact axis-to-mesh distance ≥
  radius + 0.1 mm for shafts, roots and braces (+ 0.2 mm for growth when placed), ≥ radius
  for cones.

## Checker output

`runChecker(input) → CheckerReport` (JSON-serialisable) and `checkerSummary(report)
→ string` (plain language). Report: violations (rule, layer, z, x, y, body, value,
text), counts per rule, min capacity / balance / neck margin with layer and z,
per-layer minimum margins and peak load, suction cups, specks (each speck region
with no tip attached, and each sub-pixel-minimum speck with no tip within 0.3 mm; a
note: never in `ok`, violations or counts), peak F (N) with its layer, plate/raft
contact area (report only), tip counts, unattached tips, and the planner's
`unsatisfiable` list when given. Summary order: verdict (safe / not safe, number of
problems); lowest safety margin and where; layers that cannot be made safe →
"reorient the part"; uneven spread (warning); specks (note); suction cups → "add a
vent hole ≥ 2.5–3.5 mm"; pinholes (note); weak necks; peak pull vs plate contact area.
