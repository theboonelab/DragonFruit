# Calibration plate v2 — how to read it

Print `calibration-plate.stl` as it is: it carries its own supports. Do not add supports, do not hollow, keep it flat on the plate. Use the resin and material profile you want to calibrate, at its normal lift speed.

The plate has five strips. Each strip has a mark at its left end; everything on a strip grows from left to right.

| Strip (back to front) | Mark at the left end | Sets |
|---|---|---|
| Thick discs | 3 bars | Support strength — thick |
| Standard discs | 2 bars | Support strength — standard |
| Fine discs | 1 bar | Support strength — fine |
| Bridges | cube | Max bridge span |
| Arms | cube | Max overhang |

## Thick discs (3 bars) — sets Support strength — thick

Each disc stands on 4 thick tips (0.42 mm contact on 1.4 mm columns, as the app builds them). Find the **largest disc still attached to all 4 of its tips** and enter its number as Support strength — thick.

| Disc (from the bars) | Diameter mm | Support strength if it is the largest that held |
|---|---|---|
| 1 | 4.7 | 4.41 |
| 2 | 5.8 | 6.62 |
| 3 | 6.7 | 8.82 |
| 4 | 7.5 | 11.03 |
| 5 | 8.4 | 13.78 |
| 6 | 9.2 | 16.54 |
| 7 | 10.6 | 22.05 |
| 8 | 11.8 | 27.56 |

## Standard discs (2 bars) — sets Support strength — standard

Each disc stands on 4 standard tips (0.30 mm contact on 1 mm columns, as the app builds them). Find the **largest disc still attached to all 4 of its tips** and enter its number as Support strength — standard.

| Disc (from the bars) | Diameter mm | Support strength if it is the largest that held |
|---|---|---|
| 1 | 3.4 | 2.25 |
| 2 | 4.1 | 3.38 |
| 3 | 4.8 | 4.5 |
| 4 | 5.4 | 5.63 |
| 5 | 6.0 | 7.03 |
| 6 | 6.6 | 8.44 |
| 7 | 7.6 | 11.25 |
| 8 | 8.5 | 14.06 |

## Fine discs (1 bar) — sets Support strength — fine

Each disc stands on 4 fine tips (0.24 mm contact on 0.8 mm columns, as the app builds them). Find the **largest disc still attached to all 4 of its tips** and enter its number as Support strength — fine.

| Disc (from the bars) | Diameter mm | Support strength if it is the largest that held |
|---|---|---|
| 1 | 2.7 | 1.44 |
| 2 | 3.3 | 2.16 |
| 3 | 3.8 | 2.88 |
| 4 | 4.3 | 3.6 |
| 5 | 4.8 | 4.5 |
| 6 | 5.2 | 5.4 |
| 7 | 6.1 | 7.2 |
| 8 | 6.8 | 9 |

All discs of a row held → the true number is above the last one: enter the last value. Disc 1 of a row failed → resin or exposure problem, not a support setting: fix exposure first. If your lift speed is not 240 mm/min, multiply each number by (lift ÷ 240), kept between 0.5 and 2.

## Bridges (cube) — sets Max bridge span

Bridges of rising span between two posts, nothing under them. **Max bridge span = the longest bridge whose underside is flat with no sag or strings.**

Spans left to right: 2 mm, 4 mm, 6 mm, 8 mm, 10 mm, 12 mm.

## Arms (cube) — sets Max overhang

Arms sticking out from posts, nothing under them. **Max overhang = the longest arm whose tip edge is square and complete (no curl, no missing edge).**

Arm lengths left to right: 1 mm, 2 mm, 3 mm, 4 mm, 5 mm, 6 mm.

## Enter the numbers

In the Auto Supports panel open Peel settings and enter the three Support strength numbers, Max bridge span and Max overhang. **Then set Hold to Medium** (the app never switches it for you).
