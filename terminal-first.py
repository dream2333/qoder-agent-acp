import json
import sys


def forward(line):
    sys.stdout.buffer.write(line)
    sys.stdout.buffer.flush()


pending = {}
seen = set()
for line in sys.stdin.buffer:
    message = json.loads(line)
    params = message.get("params") or {}
    update = params.get("update") or {}
    session = params.get("sessionId")
    kind = update.get("sessionUpdate")

    if kind == "tool_call_update":
        for item in update.get("content") or []:
            if item.get("type") != "terminal":
                continue
            key = (session, item["terminalId"])
            if key not in seen:
                pending[key] = line
                break
        else:
            forward(line)
        continue

    if kind == "terminal_update":
        key = (session, update["terminalId"])
        seen.add(key)
        forward(line)
        if key in pending:
            forward(pending.pop(key))
        continue

    if kind == "state_update" and update.get("state") == "idle":
        for key in [key for key in pending if key[0] == session]:
            forward(pending.pop(key))
    forward(line)

for line in pending.values():
    forward(line)
