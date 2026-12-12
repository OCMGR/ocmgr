"""Build the offline Pulse gazetteer and basemap from Natural Earth GeoJSON.

Usage: python3 scripts/generate-pulse-geography.py basemap.geojson cities.geojson countries.geojson
Sources (public domain), captured 2026-09-13:
https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_110m_admin_0_countries.geojson
https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_10m_populated_places_simple.geojson
https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_10m_admin_0_countries.geojson
No member data is involved. Gazetteer coordinates are rounded to whole degrees.
"""
import json
import pathlib
import sys

root = pathlib.Path(__file__).resolve().parents[1]
basemap = json.load(open(sys.argv[1]))['features']
cities = json.load(open(sys.argv[2]))['features']
# The coarse basemap omits small countries such as Singapore. Use the detailed
# country catalogue for name lookup without shipping its large polygon data.
countries = json.load(open(sys.argv[3]))['features']
# Several dependency polygons reuse their parent's ISO code. Keep its principal
# country row, rather than letting Clipperton Island overwrite France's centre.
by_code = {}
for f in countries:
    p = f['properties']
    iso = p['ISO_A2_EH']
    prior = by_code.get(iso)
    if prior is None or p['POP_EST'] > prior['properties']['POP_EST']:
        by_code[iso] = f
country_rows = []
polygons = []
for f in by_code.values():
    p = f['properties']
    iso = p['ISO_A2_EH']
    if iso == '-99':
        continue
    aliases = sorted({v for k, v in p.items() if isinstance(v, str) and
                      (k.startswith('NAME') or k in ['ADMIN', 'ISO_A3', 'ISO_A3_EH', 'FORMAL_EN', 'POSTAL'])
                      and v != '-99'})
    country_rows.append([p['NAME_EN'], iso, round(p['LABEL_Y']), round(p['LABEL_X']), aliases])
for f in basemap:
    p = f['properties']
    if p['ADMIN'] == 'Antarctica':
        continue
    g = f['geometry']
    for poly in (g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]):
        polygons.append([[round(x, 2), round(y, 2)] for x, y, *_ in poly[0]])
city_rows = []
for f in cities:
    p = f['properties']
    if not p['iso_a2'] or p['iso_a2'] == '-99':
        continue
    aliases = sorted({p[k] for k in ['nameascii', 'namealt'] if p.get(k)})
    city_rows.append([p['name'], p['iso_a2'], round(p['latitude']), round(p['longitude']), aliases])
for name, data in [('packages/engine/src/geography/places.json', {'countries': country_rows, 'cities': city_rows}),
                   ('apps/web/src/lib/world.json', polygons)]:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':')) + '\n')
