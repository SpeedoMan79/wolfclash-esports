#!/usr/bin/env python3
"""Offline ops tool (not used by the server). Usage: p.py backup FILE | restore FILE --yes | export FILE.csv"""
import os, sys, json, csv, urllib.request
URL, TOKEN = os.getenv('UPSTASH_REDIS_REST_URL'), os.getenv('UPSTASH_REDIS_REST_TOKEN', '')
DATA = os.getenv('DATA_FILE', 'data.json')

def cmd(*a):
    q = urllib.request.Request(URL, json.dumps(a).encode(), {'Authorization': 'Bearer ' + TOKEN})
    with urllib.request.urlopen(q, timeout=30) as r:
        return json.load(r)['result']

def dump():
    if not URL:
        with open(DATA) as f:
            return json.load(f)
    out = {k: cmd('GET', k) for k in ('arenadb', 'arenadb:v', 'vapid')}
    for pat in ('img:*', 'proof:*'):
        cur = '0'
        while True:
            cur, keys = cmd('SCAN', cur, 'MATCH', pat, 'COUNT', 100)
            for k in keys:
                out[k] = cmd('GET', k)
            if str(cur) == '0':
                break
    for k in ('audit', 'ledger:archive'):
        out[k] = cmd('LRANGE', k, 0, -1)
    return out

def write(path, data):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
        json.dump(data, f)

def main(a):
    if len(a) < 2 or a[0] not in ('backup', 'restore', 'export'):
        sys.exit(__doc__)
    op, path = a[0], a[1]
    if op == 'backup':
        d = dump()
        if not d.get('arenadb'):
            sys.exit('No database found, nothing written')
        write(path, d)
    elif op == 'restore':
        if '--yes' not in a:
            sys.exit('This overwrites live data. Add --yes')
        with open(path) as f:
            d = json.load(f)
        if not d.get('arenadb'):
            sys.exit('Not a backup file')
        if not URL:
            write(DATA, d)
        else:
            for k, v in d.items():
                if k not in ('arenadb:v', 'audit', 'ledger:archive') and v is not None:
                    cmd('SET', k, v if isinstance(v, str) else json.dumps(v))
            cmd('INCR', 'arenadb:v')
    else:
        db = dump()['arenadb']
        db = json.loads(db) if isinstance(db, str) else db
        cols = ['at', 'type', 'match', 'winner', 'amount', 'payUtr', 'ref', 'status']
        safe = lambda v: "'" + v if isinstance(v, str) and v[:1] in ('=', '+', '-', '@') else v
        with open(path, 'w', newline='') as f:
            w = csv.writer(f)
            w.writerow(cols)
            w.writerows([safe(p.get(c, '')) for c in cols] for p in db.get('payouts', []))
    print(op, 'done:', path)

if __name__ == '__main__':
    main(sys.argv[1:])
