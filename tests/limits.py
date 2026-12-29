"""The largest accepted requests, alone and at the same time, against the service with the memory that its manifest declares."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import ssl
import sys
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

from settings import actor, other, ready, root, token, url, write

SAVE = 3 * 1024 * 1024
FILE = 8 * 1024 * 1024
PART = 4_128_768


def send(path, body=None, method="GET", who=actor, revision=None, kind="application/json"):
    tls = ssl.create_default_context(cafile=root/"ca.crt")
    tls.load_cert_chain(root/"tls.crt", root/"tls.key")
    headers = {"Authorization": "Bearer " + token("org-first", who), "Content-Type": kind, "Idempotency-Key": str(uuid4())}
    if revision is not None:
        headers["If-Match"] = f'"{revision}"'
    if isinstance(body, dict):
        body = packed(body)
    try:
        answer = urlopen(Request(url.rsplit("/", 1)[0] + "/" + path, method=method, headers=headers, data=body), context=tls, timeout=120)
    except HTTPError as error:
        answer = error
    with answer:
        return answer.status, json.load(answer)


def packed(value):
    return json.dumps(value, separators=(",", ":")).encode()


def together(count, call, refusals=()):
    """Every call ends with an answer: either the result or a refusal that asks to try again."""
    with ThreadPoolExecutor(count) as pool:
        def timed(number):
            started = time.monotonic()
            return call(number), round(time.monotonic() - started, 1)
        ended = list(pool.map(timed, range(count)))
    # The time tells who refused: Authorization after about 1.3 seconds, the memory after 2, the limit for a request after 60.
    print("  ", " ".join(f"{answer[0]}:{seconds}s" for answer, seconds in ended), flush=True)
    answers = [answer for answer, _ in ended]
    statuses = [status for status, _ in answers]
    assert set(statuses) <= {200, 201, 400, 412, 413, 422, 503, *refusals}, statuses
    return answers


def filled(size, start, end):
    """A text of this size with as many small values as fit."""
    item = b'{"a":1},'
    return start + item * ((size - len(start) - len(end)) // len(item)) + end


def member(number):
    return (actor, other)[number % 2]


def deck(slides):
    colors = {name: "#202124" for name in ("dk1", "lt1", "dk2", "lt2", "hlink")}
    return dict(schema=1, title="Largest", size=dict(w=960, h=540), assets={}, guides=dict(x=[], y=[]),
                theme=dict(id="t", name="T", colors=colors, fonts=dict(heading="Roboto", body="Roboto")),
                masters=[dict(id="master", elements=[])], layouts=[dict(id="blank", masterId="master", elements=[])], slides=slides)


def slide(name, objects):
    return dict(id=name, layoutId="blank", elements=objects, notes="")


def shape(name):
    run = dict(text="Forty characters of text for one line.. ", size=12)
    return dict(id=name, type="shape", x=0, y=0, w=1, h=1, rotation=0, opacity=1, stroke=dict(width=1),
                text=dict(insets=[0, 0, 0, 0], defaults={}, paragraphs=[dict(level=0, runs=[run])] * 40))


def dense():
    for count in (1, 6):
        start = b'{"operation":"create","id":"%s","requestId":"%s","title":"Dense","slideCount":1,"parts":[{"key":"meta","body":{"slideIds":["first"],"assetIds":[],"later":['
        answers = together(count, lambda number: send("decks", filled(SAVE, start % (str(uuid4()).encode(), str(uuid4()).encode()), b"0]}}]}"), "POST", member(number)))
        # There is memory for all six, so none is refused.
        assert {status for status, _ in answers} == {200}
    ready()
    print("PASS saves with very many small values leave the service available", flush=True)


def upload(data, who=actor):
    status, started = send("imports", dict(name="Large.fpslides", contentType="application/json", size=len(data)), "POST", who)
    assert status == 201, started
    for offset in range(0, len(data), PART):
        part = data[offset:offset+PART]
        path = f"import?id={started['id']}&offset={offset}&sha256={hashlib.sha256(part).hexdigest()}"
        status, answer = send(path, part, "PUT", who, kind="application/octet-stream")
        assert status == 200, answer
    return "import/complete?id=" + started["id"]


def dense_import():
    path = upload(filled(FILE, b'{"format":"fuzzypeanut-presentation","version":1,"presentation":{"schema":1,"later":[', b"0]}}"))
    status, answer = send(path, method="POST")
    assert status in (413, 422), (status, answer)
    ready()
    print("PASS a file with very many small values is refused and the service stays available", flush=True)


def imported():
    objects = [shape(f"o{number}") for number in range(100)]
    count = (FILE - 10_000) // len(packed(slide("s100", objects)))
    data = packed(dict(format="fuzzypeanut-presentation", version=1, presentation=deck([slide(f"s{number}", objects) for number in range(count)])))
    paths = [upload(data, member(number)) for number in range(2)]
    status, answer = send(paths[0], method="POST")
    assert status == 201, answer
    write("largest", json.dumps([answer["reference"]["id"], count]))
    together(2, lambda number: send(paths[1], method="POST", who=other))
    ready()
    print("PASS the largest file can be imported", flush=True)


def opened():
    identifier, count = json.loads((root/"largest").read_text())
    answers = together(24, lambda number: send(f"decks?id={identifier}&part=slide:s{number % count}"))
    assert {status for status, _ in answers} == {200}
    # A slide of the largest size, read by many at the same time.
    big = str(uuid4())
    body = dict(id="first", elements=[shape(f"o{number}") for number in range(900)], notes="")
    body["notes"] = "n" * (SAVE - 4096 - len(packed(body)))
    status, answer = send("decks", dict(operation="create", id=big, requestId=str(uuid4()), title="Large", slideCount=1, parts=[
        dict(key="meta", body=dict(schema=1, title="Large", slideIds=["first"], assetIds=[])), dict(key="slide:first", body=body)]), "POST")
    assert status == 200, answer
    write("large-slide", big)
    answers = together(12, lambda number: send(f"decks?id={big}&part=slide:first"))
    assert 200 in {status for status, _ in answers}
    ready()
    print("PASS the largest presentation and slide can be opened, also by several requests at the same time", flush=True)


def edited():
    big = (root/"large-slide").read_text()
    def change(number):
        value = {**shape(f"o{number}"), "x": 5}
        return send("decks", dict(operation="save", id=big, requestId=str(uuid4()),
                                  parts=[dict(key="slide:first", objects=[dict(id=f"o{number}", value=value)])]), "POST", revision=1)
    status, answer = change(20)
    assert status == 200, answer
    together(8, change)
    ready()
    print("PASS objects of the largest slide can be changed, also at the same time", flush=True)


def exported():
    identifier, _ = json.loads((root/"largest").read_text())
    status, answer = send("exports", dict(id=identifier, contentType="application/json"), "POST")
    assert status == 201, answer
    together(2, lambda number: send("exports", dict(id=identifier, contentType="application/json"), "POST"))
    answers = together(4, lambda number: send(f"export/chunk?id={answer['id']}&seq={number % answer['chunks']}"))
    assert 200 in {status for status, _ in answers}
    ready()
    print("PASS the largest presentation can be exported", flush=True)


def numbers():
    """The database writes numbers out, so a short one can become long."""
    def save(value, count=1):
        identifier = str(uuid4())
        parts = [dict(key="meta", body=dict(schema=1, title="Numbers", slideIds=["first"], assetIds=[])),
                 dict(key="slide:first", body=dict(id="first", elements=[], notes="", numbers=["number"] * count))]
        body = packed(dict(operation="create", id=identifier, requestId=str(uuid4()), title="Numbers", slideCount=1, parts=parts))
        return identifier, send("decks", body.replace(b'"number"', value.encode()), "POST")[0]
    assert save("0e-16000")[1] == save("1e999")[1] == 400
    identifier, status = save("1e-300")
    assert status == 200, status
    assert send(f"decks?id={identifier}&part=slide:first")[1]["numbers"] == [1e-300]
    assert save("1e300", 20_000)[1] == 413
    print("PASS stored numbers keep a bounded length", flush=True)


def mixed():
    """Many members at once, on a service that has already handled large requests."""
    identifier, _ = json.loads((root/"largest").read_text())
    big = (root/"large-slide").read_text()
    revision = send(f"decks?id={big}")[1]["revision"]
    calls = [lambda number: send(f"decks?id={big}&part=slide:first"),
             lambda number: send("exports", dict(id=identifier, contentType="application/json"), "POST"),
             lambda number: send("decks", dict(operation="save", id=big, requestId=str(uuid4()),
                 parts=[dict(key="slide:first", objects=[dict(id=f"o{number}", value={**shape(f"o{number}"), "x": number})])]), "POST", revision=revision)]
    for first in (100, 200):
        # A member has at most 8 open exports. More are refused with 409.
        assert 200 in {status for status, _ in together(20, lambda number: calls[number % 3](first + number), refusals=(409,))}
    ready()
    print("PASS many large requests at the same time leave the service available", flush=True)


STEPS = dict(numbers=numbers, dense=dense, dense_import=dense_import, imported=imported, opened=opened, edited=edited, exported=exported,
             mixed=mixed)
if __name__ == "__main__":
    for step in sys.argv[1:] or STEPS:
        STEPS[step]()
