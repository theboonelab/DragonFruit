# Calibration plate — how to read it

Print `calibration-plate.stl` as it is: it carries its own supports. Do not add supports, do not hollow, keep it flat on the plate. Use the resin and material profile you want to calibrate, at its normal lift speed.

The 3 mm cube marks the left end. Three rows, front to back as seen from the cube side:

## Row 1 — discs (sets Support strength)

Each disc stands on 4 tips of 0.4 mm. Discs grow left to right. After the print, find the **largest disc still attached to all its tips**; read its Support strength below. If your lift speed is not 240 mm/min, multiply by (lift ÷ 240), kept between 0.5 and 2.

| Disc (from the cube) | Diameter mm | Support strength if it is the largest that held |
|---|---|---|
| 1 | 4.5 | 4 |
| 2 | 5.5 | 6 |
| 3 | 6.4 | 8 |
| 4 | 7.1 | 10 |
| 5 | 8.0 | 12.5 |
| 6 | 8.7 | 15 |
| 7 | 10.1 | 20 |
| 8 | 11.3 | 25 |

All discs held → the true number is above the last one: keep the last value. Disc 1 failed → resin or exposure problem, not a support setting: fix exposure first.

## Row 2 — bridges (sets Max bridge span)

Bridges of rising span between two posts, nothing under them. **Max bridge span = the longest bridge whose underside is flat with no sag or strings.**

Spans left to right: 2 mm, 4 mm, 6 mm, 8 mm, 10 mm, 12 mm.

## Row 3 — arms (sets Max overhang)

Arms sticking out from posts, nothing under them. **Max overhang = the longest arm whose tip edge is square and complete (no curl, no missing edge).**

Arm lengths left to right: 1 mm, 2 mm, 3 mm, 4 mm, 5 mm, 6 mm.

Enter the three numbers in the panel under Peel settings. Keep Safety factor at 1.5 unless the calibrated supports are still too many.
