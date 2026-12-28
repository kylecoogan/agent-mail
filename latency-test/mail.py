#!/usr/bin/env python3
"""Throwaway latency test between two cloud machines. Never merge.

A message is one small JSON object with a tag (which test) and seq (which round).
Routes:
  git    an empty commit on MY branch, whose commit message is the JSON; the other side fetches that branch
  files  one file in the project's shared folder

  mail.py send  ROUTE ME PEER TAG SEQ TEXT     send one message
  mail.py wait  ROUTE ME PEER TAG SEQ [SECS]   block until that message from PEER arrives, print it
  mail.py echo  ROUTE ME PEER TAG COUNT        answer COUNT pings by script, no model involved
  mail.py ping  ROUTE ME PEER TAG COUNT [SECS] send COUNT pings one at a time, print round-trip times
  mail.py clock                                this machine's clock error against github.com
ME and PEER are branch names.
"""
import json, os, pathlib, re, statistics, subprocess, sys, time, email.utils
HERE = pathlib.Path(__file__).resolve().parent
SHARED = pathlib.Path('/mnt/project-files/agent-mail-latency/box')
POLL = 0.25

def git(*a, check=True):
    r = subprocess.run(['git', '-C', str(HERE), *a], capture_output=True, text=True, timeout=60)
    if check and r.returncode: raise RuntimeError(f'git {a[0]} failed: {r.stderr.strip()[-300:]}')
    return r.stdout

def slug(b): return re.sub(r'\W+', '-', b)

def send(route, me, peer, tag, seq, text):
    msg = json.dumps({'tag': tag, 'seq': int(seq), 'from': me, 'text': text, 'clock': round(time.time(), 3)})
    if route == 'git':
        assert me not in ('main', 'master') and git('branch', '--show-current').strip() == me, 'be on your own branch'
        git('commit', '-q', '--allow-empty', '-m', msg)
        git('push', '-q', 'origin', f'HEAD:refs/heads/{me}')
    else:
        d = SHARED / slug(me); d.mkdir(parents=True, exist_ok=True)
        tmp = d / f'.{tag}-{seq}.tmp'; tmp.write_text(msg); os.replace(tmp, d / f'{tag}-{seq}.json')

def look(route, peer, tag, seq):
    if route == 'git':
        git('fetch', '-q', 'origin', peer)
        for line in git('log', '-n', '60', '--format=%s', 'FETCH_HEAD').splitlines():
            if line.startswith('{'):
                m = json.loads(line)
                if m['tag'] == tag and m['seq'] == int(seq): return m
        return None
    p = SHARED / slug(peer) / f'{tag}-{seq}.json'
    try: os.listdir(p.parent); return json.loads(p.read_text())
    except (FileNotFoundError, ValueError): return None

def wait(route, peer, tag, seq, secs):
    end = time.monotonic() + float(secs)
    while time.monotonic() < end:
        m = look(route, peer, tag, seq)
        if m: return m
        time.sleep(POLL)
    return None

def clock():
    lo, hi = -1e9, 1e9
    for _ in range(12):
        b = time.time()
        h = subprocess.run(['curl', '-sSI', '-m', '10', 'https://github.com/'], capture_output=True, text=True).stdout
        a = time.time(); d = [l for l in h.splitlines() if l.lower().startswith('date:')]
        if not d: continue
        s = email.utils.parsedate_to_datetime(d[-1][5:].strip()).timestamp()
        lo, hi = max(lo, s - a), min(hi, s + 1 - b); time.sleep(0.13)
    return f'add between {lo:.2f} s and {hi:.2f} s to this clock to get server time'

if __name__ == '__main__':
    c, a = sys.argv[1], sys.argv[2:]
    if c == 'clock': print(clock()); sys.exit()
    route, me, peer, tag, seq = a[:5]
    if c == 'send': send(route, me, peer, tag, seq, ' '.join(a[5:])); print('sent')
    elif c == 'wait':
        m = wait(route, peer, tag, seq, a[5] if len(a) > 5 else 100)
        print(json.dumps(m) if m else 'TIMEOUT'); sys.exit(0 if m else 1)
    elif c == 'echo':
        for i in range(1, int(seq) + 1):
            m = wait(route, peer, tag, i, 240)
            if not m: print(f'no ping {i}'); sys.exit(1)
            send(route, me, peer, tag, i, 'echo ' + m['text']); print(f'echoed {i}', flush=True)
    elif c == 'ping':
        ts = []
        for i in range(1, int(seq) + 1):
            t = time.monotonic(); send(route, me, peer, tag, i, f'ping {i}'); s = time.monotonic() - t
            m = wait(route, peer, tag, i, a[5] if len(a) > 5 else 60)
            r = time.monotonic() - t; print(f'{i}: send {s:.2f} s, round trip {r:.2f} s' if m else f'{i}: MISSED', flush=True)
            if m: ts.append(r)
        if ts: print(f'got {len(ts)}/{seq}: median {statistics.median(ts):.2f}, min {min(ts):.2f}, max {max(ts):.2f}')
