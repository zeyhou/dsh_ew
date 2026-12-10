"""Translate the supported, software-only Companion graph as data."""

import ast
import hashlib
import re
from pathlib import Path
from tempfile import TemporaryDirectory

from gr_autopilot.flowgraph.grc_export import build_grc
from gr_autopilot.flowgraph.grc_import import UnsupportedFlowgraph, _BLOCK_TO_SKILL, load_grc
from gr_autopilot.modulation import get
from gr_autopilot.tools.service import ToolError


SOURCE = "blocks_vector_source_x"
NOISE = "analog_noise_source_x"
CHANNEL = "blocks_add_xx"
SINK = "blocks_vector_sink_x"
BLOCKS = frozenset([SOURCE, NOISE, CHANNEL, SINK, *_BLOCK_TO_SKILL])
GRC_MAX_BYTES = 128 * 1024
COSMETIC = frozenset({"alias", "affinity", "comment", "minoutbuf", "maxoutbuf"})


def reject(message):
    raise ToolError("single_carrier_unsupported_grc", message)


def chain(document):
    if not isinstance(document, dict) or not isinstance(document.get("blocks"), list) \
            or not isinstance(document.get("connections"), list) or len(document["blocks"]) > 32:
        reject("Expected a GNU Radio Companion YAML document with up to 32 supported blocks.")
    blocks = {}
    for block in document["blocks"]:
        if not isinstance(block, dict):
            reject("Each Companion block must be an object.")
        name, kind = block.get("name"), block.get("id")
        flags = block.get("states", {})
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", name) or name in blocks:
            reject("Each block must have a unique Companion identifier.")
        if not isinstance(kind, str) or kind not in BLOCKS:
            reject(f"Unsupported Companion block {name}: {kind}.")
        if not isinstance(flags, dict) or flags.get("state", "enabled") != "enabled" \
                or not isinstance(block.get("parameters"), dict):
            reject(f"Block {name} must be enabled and have a parameter object.")
        blocks[name] = block
    single = {}
    for kind in (SOURCE, NOISE, CHANNEL, SINK):
        matches = [name for name, block in blocks.items() if block["id"] == kind]
        if len(matches) != 1:
            reject(f"The software graph needs exactly one {kind} block.")
        single[kind] = matches[0]
    following = {}
    noise_wired = False
    for cable in document["connections"]:
        if not isinstance(cable, (list, tuple)) or len(cable) != 4:
            reject("Expected Companion connections with two explicit ports.")
        head, send, tail, receive = cable
        if not isinstance(head, str) or not isinstance(tail, str) or head not in blocks or tail not in blocks:
            reject("A connection refers to an unknown Companion block.")
        if head == single[NOISE] and tail == single[CHANNEL] and str(send) == "0" and str(receive) == "1" and not noise_wired:
            noise_wired = True
            continue
        if head == single[NOISE] or tail == single[NOISE] or str(send) != "0" or str(receive) != "0" or head in following:
            reject("Use one linear signal chain and connect Gaussian noise to channel input 1.")
        following[head] = tail
    order, seen, name = [], set(), single[SOURCE]
    while name is not None and name not in seen:
        order.append(name)
        seen.add(name)
        name = following.get(name)
    if (not noise_wired or name is not None or order[-1] != single[SINK]
            or len(order) != len(blocks) - 1 or len(following) != len(order) - 1):
        reject("Connect every signal block from the payload source to the recovered-symbol sink without cycles.")
    return [blocks[node] for node in order] + [blocks[single[NOISE]]]


def expression(value):
    if not isinstance(value, str):
        return value
    try:
        return ast.dump(ast.parse(value, mode="eval"))
    except (SyntaxError, ValueError, RecursionError):
        return value


def same_parameter(left, right):
    if left == right:
        return True
    if type(left) != type(right) and isinstance(left, (str, int, float)) and isinstance(right, (str, int, float)):
        left, right = str(left), str(right)
    return expression(left) == expression(right)


def import_grc(text):
    import yaml

    raw = text.encode("utf-8")
    if len(raw) > GRC_MAX_BYTES:
        reject("The Companion file exceeds 128 KiB.")
    try:
        for token in yaml.scan(text):
            if isinstance(token, (yaml.tokens.AnchorToken, yaml.tokens.AliasToken, yaml.tokens.TagToken)):
                reject("Use plain Companion YAML without anchors, aliases or explicit tags.")
        document = yaml.safe_load(text)
        incoming = chain(document)
        options = document.get("options")
        if not isinstance(options, dict) or not isinstance(options.get("parameters"), dict):
            reject("Expected a Companion options block with a parameter object.")
        with TemporaryDirectory(prefix="ew-grc-") as temporary:
            path = Path(temporary) / "flowgraph.grc"
            path.write_bytes(raw)
            parsed = load_grc(path)
        reference = chain(build_grc(parsed.spec))
    except (yaml.YAMLError, UnsupportedFlowgraph, KeyError, TypeError, ValueError, OverflowError, RecursionError) as error:
        reject(f"Unsupported Companion document: {str(error)[:200]}")
    if [block["id"] for block in incoming] != [block["id"] for block in reference]:
        reject("The Companion chain cannot be represented by the built-in single-carrier spec.")
    for incoming_block, reference_block in zip(incoming, reference):
        kind = incoming_block["id"]
        generated = {"vector", "repeat"} if kind == SOURCE else {"amp", "seed"} if kind == NOISE else set()
        actual, expected = incoming_block["parameters"], reference_block["parameters"]
        for key, value in expected.items():
            if key not in generated and key not in COSMETIC and not same_parameter(actual.get(key), value):
                reject(f"Unsupported parameter {incoming_block['name']}.{key}; export a supported template before editing.")
        extras = actual.keys() - expected.keys() - COSMETIC
        if extras:
            reject(f"Unsupported parameter fields on {incoming_block['name']}: {', '.join(sorted(map(str, extras)))}.")
    parsed.spec.pulse_shape["type"] = "rrc"
    if "rrc_pulse_shape" not in parsed.spec.tx_chain and "rrc_matched_filter" not in parsed.spec.rx_chain:
        parsed.spec.pulse_shape["sps"] = 1
    return parsed.spec, hashlib.sha256(raw).hexdigest()


def export_grc(spec):
    import yaml

    document = build_grc(spec, title=f"Embodied Waveform: {spec.structure_id}")
    payload = next(block for block in document["blocks"] if block["id"] == SOURCE)
    constellation = get(spec.modulation)
    payload["parameters"]["vector"] = repr(list(range(2 ** constellation.bits_per_symbol))) + " * 128"
    payload["parameters"]["repeat"] = "False"
    payload["parameters"]["comment"] = "Finite demonstration payload. The software simulator uses its seeded trial payload."
    spec.structure_id = document["options"]["parameters"]["id"]
    return yaml.safe_dump(document, sort_keys=False, width=120)
