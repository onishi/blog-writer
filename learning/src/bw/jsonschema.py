"""A small JSON Schema (2020-12) validator: the subset the artifact schemas use.

Supported: type, const, enum, properties, required, additionalProperties (bool or schema),
items, minimum, maximum, minLength, pattern, and $ref to "#/$defs/...". Anything else in a
schema is an error, so a schema never silently means more than this code checks. The same
subset is implemented in packages/artifact-loader/verify.mjs.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

KNOWN = {
    "$schema", "$id", "$defs", "$ref", "title", "description", "type", "const", "enum",
    "properties", "required", "additionalProperties", "items", "minimum", "maximum",
    "minLength", "pattern",
}  # fmt: skip

SCHEMA_DIR = Path(__file__).resolve().parents[3] / "packages" / "schema"


def load(name: str, base: Path | None = None) -> dict:
    """A schema from packages/schema, e.g. 'artifact/manifest.schema.json'."""
    return json.loads(((base or SCHEMA_DIR) / name).read_text(encoding="utf-8"))


def _type_ok(value, t: str) -> bool:
    match t:
        case "object":
            return isinstance(value, dict)
        case "array":
            return isinstance(value, list)
        case "string":
            return isinstance(value, str)
        case "integer":
            return isinstance(value, int) and not isinstance(value, bool)
        case "number":
            return isinstance(value, int | float) and not isinstance(value, bool)
        case "boolean":
            return isinstance(value, bool)
        case "null":
            return value is None
    raise ValueError(f"unknown type {t!r}")


def errors(value, schema: dict, root: dict | None = None, path: str = "$") -> list[str]:
    """Every violation as 'path: message'; empty when valid."""
    root = root or schema
    unknown = set(schema) - KNOWN
    if unknown:
        raise ValueError(f"{path}: unsupported schema keywords {sorted(unknown)}")
    if "$ref" in schema:
        ref = schema["$ref"]
        if not ref.startswith("#/$defs/"):
            raise ValueError(f"{path}: only local $defs refs are supported, not {ref}")
        return errors(value, root["$defs"][ref.removeprefix("#/$defs/")], root, path)
    out: list[str] = []
    if "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_type_ok(value, t) for t in types):
            return [f"{path}: expected {'/'.join(types)}, got {type(value).__name__}"]
    if "const" in schema and value != schema["const"]:
        out.append(f"{path}: must be {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        out.append(f"{path}: {value!r} is not one of {schema['enum']}")
    if isinstance(value, str):
        if len(value) < schema.get("minLength", 0):
            out.append(f"{path}: shorter than {schema['minLength']}")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            out.append(f"{path}: {value!r} does not match {schema['pattern']}")
    if _type_ok(value, "number"):
        if "minimum" in schema and value < schema["minimum"]:
            out.append(f"{path}: below {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            out.append(f"{path}: above {schema['maximum']}")
    if isinstance(value, dict):
        props = schema.get("properties", {})
        for key in schema.get("required", []):
            if key not in value:
                out.append(f"{path}: missing {key}")
        extra = schema.get("additionalProperties", True)
        for key, v in value.items():
            if key in props:
                out += errors(v, props[key], root, f"{path}.{key}")
            elif extra is False:
                out.append(f"{path}: unexpected {key}")
            elif isinstance(extra, dict):
                out += errors(v, extra, root, f"{path}.{key}")
    if isinstance(value, list) and "items" in schema:
        for i, v in enumerate(value):
            out += errors(v, schema["items"], root, f"{path}[{i}]")
    return out
