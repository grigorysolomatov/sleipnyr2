#!/usr/bin/env python3
"""Secure drop, agent side. Contents go to files (mode 600), never to stdout.

  drop.py ask THREAD "What to send"   prints the marker for the reply
  drop.py take ID --to FILE           text to FILE (one trailing newline)
  drop.py take ID --dir DIR           text.txt and the files into DIR

Env: SLEIPNYR2_MCP_KEY (required), SLEIPNYR2_URL (http://127.0.0.1:8180).
"""
import argparse, base64, json, os, sys, urllib.error, urllib.request


def call(path, body):
    base = os.environ.get("SLEIPNYR2_URL", "http://127.0.0.1:8180")
    req = urllib.request.Request(
        base + "/p/drop/drops" + path, json.dumps(body).encode(),
        {"content-type": "application/json",
         "authorization": "Bearer " + os.environ["SLEIPNYR2_MCP_KEY"]})
    try:
        return json.load(urllib.request.urlopen(req, timeout=60))
    except urllib.error.HTTPError as e:
        sys.exit(f"HTTP {e.code}: {e.read().decode()[:200]}")


def create(path):
    return os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                             0o600), "wb")


ap = argparse.ArgumentParser()
sub = ap.add_subparsers(dest="cmd", required=True)
a = sub.add_parser("ask")
a.add_argument("thread")
a.add_argument("label")
t = sub.add_parser("take")
t.add_argument("id")
g = t.add_mutually_exclusive_group(required=True)
g.add_argument("--to")
g.add_argument("--dir")
o = ap.parse_args()

if o.cmd == "ask":
    print(call("", {"thread": o.thread, "label": o.label})["marker"])
    sys.exit()
# open the target first: a take works only once
if o.dir:
    os.makedirs(o.dir, mode=0o700, exist_ok=True)
out = create(o.to or os.path.join(o.dir, "text.txt"))
d = call(f"/{o.id}/take", {})
text = d["text"].strip()
with out:
    out.write((text + "\n").encode() if text else b"")
print(f"text: {len(text)} characters")
folder = o.dir or os.path.dirname(os.path.abspath(o.to))
for i, f in enumerate(d["files"], 1):
    name = f"{i}-" + os.path.basename(f["name"].replace("\\", "/"))
    with create(os.path.join(folder, name)) as fh:
        fh.write(base64.b64decode(f["base64"]))
    print("file:", os.path.join(folder, name))
