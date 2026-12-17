"""Shrink the Overture Nigeria pull (scripts/pull-overture.py) into data/overture-ng.json.gz.

Rows are [name, lat, lng, kind, confidence]. Only kinds a driver can point at are kept.
Usage: python3 scripts/build-overture.py ng_places.parquet data/overture-ng.json.gz
"""
import gzip, json, sys
import pyarrow.parquet as pq

# Overture basic_category or taxonomy value -> kind code used by src/server/overture.ts
KINDS = {
    'gas_station': 'fuel',
    'bank_or_credit_union': 'bank', 'bank': 'bank',
    'christian_place_of_worship': 'church', 'muslim_place_of_worship': 'mosque',
    'hospital': 'hospital',
    'hotel': 'hotel', 'lodging': 'hotel',
    'police_station': 'police',
    'elementary_school': 'school', 'high_school': 'school', 'college_university': 'school', 'school': 'school',
    'shopping_mall': 'mall',
    'bus_station': 'bus',
    'farmers_market': 'market',
    'pharmacy_and_drug_store': 'pharmacy', 'pharmacy': 'pharmacy',
    'restaurant': 'eatery', 'fast_food_restaurant': 'eatery',
}
MIN_CONF = 0.3

src, dst = sys.argv[1], sys.argv[2]
t = pq.read_table(src).to_pydict()
seen, rows = set(), []
for name, bc, tx, lng, lat, conf in zip(t['name'], t['basic_category'], t['taxonomy'], t['lng'], t['lat'], t['confidence']):
    kind = KINDS.get(bc) or KINDS.get(tx)
    if not kind or conf is None or conf < MIN_CONF or not name or len(name.strip()) < 3:
        continue
    key = (name.strip().lower(), kind, round(lat, 3), round(lng, 3))
    if key in seen:
        continue
    seen.add(key)
    rows.append([name.strip(), round(lat, 5), round(lng, 5), kind, round(conf, 2)])
rows.sort(key=lambda r: (r[1], r[2]))
with gzip.open(dst, 'wt', encoding='utf-8', compresslevel=9) as f:
    json.dump({'source': 'Overture Maps Foundation, places theme', 'release': '2026-12-16.0', 'rows': rows}, f, ensure_ascii=False, separators=(',', ':'))
from collections import Counter
print(len(rows), Counter(r[3] for r in rows).most_common())
