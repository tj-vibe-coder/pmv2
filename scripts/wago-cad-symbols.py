#!/usr/bin/env python3
"""Turn manufacturer 2D CAD (CADENAS PARTcommunity DXF, "top" view) into the
panel layout editor's symbol library: src/utils/calcsheet/panelSymbolsWago.ts.

Usage:  python3 scripts/wago-cad-symbols.py "~/Downloads/IOCT CAD/WAGO"

Each part folder holds <part>_front/right/top.dxf as downloaded. The "top"
view is the face seen from the front of the panel: the device's length runs
along X and its width along the DIN rail along Y. It is rotated so the rail
runs left-right on the plate, only the visible-edge layer (AM_0) is kept,
arcs / ellipses are flattened and the result stored as polylines in 0.1 mm
units, origin top-left, y down. Needs `pip install ezdxf`.

The DXFs are downloaded per project for IOCT's own panel designs — keep the
library to the parts we actually build with.
"""
import os
import sys
import glob

import ezdxf
from ezdxf.path import make_path

# Folder-name prefix → catalogue part number used in terminalWiring.ts / siemensPlc.ts.
PARTS = {
    '2002-1201': ('2002-1201', 'Terminal block 2.5 mm², 2-conductor'),
    '2002-1207': ('2002-1207', 'Ground terminal block 2.5 mm²'),
    '2002-1292': ('2002-1292', 'End plate for 2002-1201'),
    '2002-1611': ('2002-1611/1000-541', 'Fuse terminal block with fuse plug'),
    '2002-2201': ('2002-2201', 'Terminal block 2-level 2.5 mm²'),
    '2002-2292': ('2002-2292', 'End plate for 2-level terminal'),
    '2004-1201': ('2004-1201', 'Terminal block 4 mm², 2-conductor'),
    '2004-1292': ('2004-1292', 'End plate for 2004-1201'),
    '249-116': ('249-116', 'End stop'),
    '857-304': ('857-304', 'Slim relay 24 V DC, 1 CO'),
    '2787-2144': ('2787-2144', 'Power supply 24 V DC 5 A (Pro 2)'),
    '2787-2146': ('2787-2146', 'Power supply 24 V DC 10 A (Pro 2)'),
    '2787-2147': ('2787-2147', 'Power supply 24 V DC 20 A (Pro 2)'),
    '787-722': ('787-722', 'Power supply 24 V DC 5 A (Eco)'),
    '787-732': ('787-732', 'Power supply 24 V DC 10 A (Eco)'),
    '787-734': ('787-734', 'Power supply 24 V DC 20 A (Eco)'),
    '787-736': ('787-736', 'Power supply 24 V DC 40 A (Eco)'),
}
GEOM = {'LINE', 'ARC', 'CIRCLE', 'ELLIPSE', 'LWPOLYLINE', 'POLYLINE', 'SPLINE'}
TOL = 0.06  # mm — endpoints closer than this are joined


def segments(msp):
    out = []
    for e in msp:
        if e.dxftype() not in GEOM or e.dxf.layer != 'AM_0':
            continue
        if e.dxftype() == 'LINE':
            pts = [e.dxf.start, e.dxf.end]
        else:
            pts = list(make_path(e).flattening(0.05))
        pts = [(float(p[0]), float(p[1])) for p in pts]
        if len(pts) >= 2:
            out.append(pts)
    return out


def chain(polys):
    """Greedy join of polylines that share an endpoint."""
    polys = [list(p) for p in polys]
    done = []
    while polys:
        cur = polys.pop()
        grown = True
        while grown:
            grown = False
            for i, p in enumerate(polys):
                if dist(cur[-1], p[0]) < TOL:
                    cur += p[1:]
                elif dist(cur[-1], p[-1]) < TOL:
                    cur += p[-2::-1]
                elif dist(cur[0], p[-1]) < TOL:
                    cur = p[:-1] + cur
                elif dist(cur[0], p[0]) < TOL:
                    cur = p[:0:-1] + cur
                else:
                    continue
                polys.pop(i)
                grown = True
                break
        done.append(cur)
    return done


def dist(a, b):
    return abs(a[0] - b[0]) + abs(a[1] - b[1])


def simplify(pts):
    """Drop repeated and collinear points (in 0.1 mm ints)."""
    out = []
    for p in pts:
        if out and p == out[-1]:
            continue
        if len(out) >= 2:
            (ax, ay), (bx, by) = out[-2], out[-1]
            if (bx - ax) * (p[1] - ay) - (by - ay) * (p[0] - ax) == 0:
                out[-1] = p
                continue
        out.append(p)
    return out


def convert(path):
    msp = ezdxf.readfile(path).modelspace()
    polys = chain(segments(msp))
    xs = [p[0] for pl in polys for p in pl]
    ys = [p[1] for pl in polys for p in pl]
    max_x, max_y = max(xs), max(ys)
    # Rotate 90° CCW then flip to screen (y down): plate x = maxY − Y, plate y = maxX − X.
    out = []
    for pl in polys:
        q = simplify([(round((max_y - y) * 10), round((max_x - x) * 10)) for x, y in pl])
        if len(q) >= 2:
            out.append([c for pt in q for c in pt])
    w = round((max_y - min(ys)) * 10) / 10
    h = round((max_x - min(xs)) * 10) / 10
    return w, h, out


def main():
    src = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else '~/Downloads/IOCT CAD/WAGO')
    here = os.path.dirname(os.path.abspath(__file__))
    dest = os.path.join(here, '..', 'src', 'utils', 'calcsheet', 'panelSymbolsWago.ts')
    entries = []
    for folder in sorted(glob.glob(os.path.join(src, '*'))):
        name = os.path.basename(folder)
        key = next((k for k in PARTS if name.startswith(k + ' ') or name == k), None)
        top = glob.glob(os.path.join(folder, '*_top.dxf'))
        if not key or not top:
            continue
        part, label = PARTS[key]
        w, h, polys = convert(top[0])
        body = ',\n'.join('    [' + ','.join(str(c) for c in pl) + ']' for pl in polys)
        entries.append(f"  '{part}': {{ label: '{label}', w: {w}, h: {h}, p: [\n{body},\n  ] }},")
        print(f'{part:20s} {w:6.1f} x {h:6.1f} mm  {len(polys)} polylines')
    with open(dest, 'w') as f:
        f.write('// GENERATED by scripts/wago-cad-symbols.py from WAGO 2D CAD (CADENAS PARTcommunity,\n')
        f.write('// DXF "top" view) — do not edit by hand; re-run the script to add parts.\n')
        f.write('// Plate orientation (DIN rail left-right), polylines in 0.1 mm, origin top-left, y down.\n')
        f.write("import type { SymbolDef } from './panelSymbols';\n\n")
        f.write('export const WAGO_SYMBOLS: Record<string, SymbolDef> = {\n')
        f.write('\n'.join(entries))
        f.write('\n};\n')
    print('wrote', os.path.relpath(dest))


if __name__ == '__main__':
    main()
