"""Extract a Python package's API reference as JSON for docs-build to render.

Reads a project's API layout (``api.yml``, in quartodoc's layout format) and
writes ``reference/api.json``: the API index
sections, the pages, the objects documented on each and their parsed
docstrings. docs-build turns that into MDX, so this module only does what needs
griffe: loading the package, choosing members and normalising docstrings.

Member selection follows quartodoc's ``Auto`` options (``members``,
``include_imports``, ``include_empty``, ``exclude``, ``children``, ...), plus:

* ``extra_members`` on a content entry: names its module imports but leaves out
  of ``__all__``; they are documented together with ``__all__``.
* ``groups`` on a module entry: ``{title, members}`` sub-headings its page's
  members are sorted under. ``"..."`` stands for every member not listed in any
  group; without one, an unlisted member fails the build.
* ``autosummary`` roots on a section (module names relative to ``package``, or
  ``{name, package}`` mappings; omit ``name`` for the package itself), expanded
  like Sphinx's ``.. autosummary:: :recursive:`` with
  ``autosummary_ignore_module_all = False``: a package with ``__all__``
  documents just those names and recurses only into submodules named in it; a
  package without ``__all__`` recurses into every public submodule.

Docstring normalisation:

* A class's ``__init__`` docstring sections (Parameters, ...) are added to the
  class's when the class docstring has no section of that kind.
* Returns/Yields items whose "name" griffe misread are fixed (see
  ``_return_row``).
* Sphinx docstrings write ``:param \\**kwargs:`` (the backslash is RST
  escaping); griffe compares the name backslash and all, so it never matches the
  signature. The backslashes are dropped first.
* A Pydantic model gets the ``__init__`` Pydantic generates from its fields
  (see ``_pydantic_init``), so its signature and ``Args:`` match runtime.
* A Google section title straight after text (no blank line above), which
  Napoleon accepts but griffe reads as text, gets a blank line above it.
"""
from __future__ import annotations

import ast
import json
import logging
import re
import sys
from dataclasses import dataclass, field, fields
from pathlib import Path
from typing import Any

import griffe
import yaml
from griffe._internal.docstrings import google as _griffe_google
from griffe._internal.docstrings import sphinx as _griffe_sphinx

SCHEMA_VERSION = 1

_PARSER_OPTIONS: dict[str, dict[str, Any]] = {
    # griffe starts a new return item at every unindented line of a Google
    # `Returns:` block, splitting wrapped descriptions into several items.
    "google": {"returns_multiple_items": False},
}

_parse_sphinx_directive = _griffe_sphinx._parse_directive


def _parse_sphinx_directive_unescaped(*args, **kwargs):
    parsed = _parse_sphinx_directive(*args, **kwargs)
    parsed.directive_parts = [part.replace("\\*", "*") for part in parsed.directive_parts]
    return parsed


_griffe_sphinx._parse_directive = _parse_sphinx_directive_unescaped


class _WarningTally(logging.StreamHandler):
    """Prints griffe's warnings as its default handler would, counting them."""

    def __init__(self) -> None:
        super().__init__()
        self.setLevel(logging.WARNING)
        self.count = 0
        self.files: set[str] = set()

    def emit(self, record: logging.LogRecord) -> None:
        self.count += 1
        if m := re.match(r"(\S+):\d+: ", record.getMessage()):
            self.files.add(m[1])
        super().emit(record)


_griffe_warnings = _WarningTally()
logging.getLogger("griffe").addHandler(_griffe_warnings)


# Options ----------------------------------------------------------------------


@dataclass
class Options:
    """quartodoc ``AutoOptions``: which members of an object are documented."""

    signature_name: str = "relative"
    members: list[str] | None = None
    include_private: bool = False
    include_imports: bool = False
    include_empty: bool = False
    include_inherited: bool = False
    include_attributes: bool = True
    include_classes: bool = True
    include_functions: bool = True
    exclude: list[str] | None = None
    children: str = "embedded"
    member_order: str = "alphabetical"
    member_options: dict | None = None
    # Only static analysis is supported; `dynamic: false` is accepted.
    dynamic: bool | None = None
    # Only explicitly given options override inherited ones.
    specified: frozenset[str] = field(default=frozenset(), repr=False)

    @classmethod
    def parse(cls, raw: dict | None) -> Options:
        raw = dict(raw or {})
        known = {f.name for f in fields(cls)} - {"specified"}
        if unknown := set(raw) - known:
            sys.exit(f"Unsupported options: {', '.join(sorted(unknown))}")
        if raw.get("children", "embedded") not in {"embedded", "flat"}:
            sys.exit(f"Unsupported children: {raw['children']}")
        if raw.get("dynamic"):
            sys.exit("Unsupported option: dynamic (only static analysis is supported)")
        return cls(**raw, specified=frozenset(raw))

    def explicit(self) -> dict:
        return {name: getattr(self, name) for name in self.specified}


# Loading ----------------------------------------------------------------------


class _Loader:
    """quartodoc's ``get_object`` over one griffe loader."""

    def __init__(self, parser: str) -> None:
        self.griffe = griffe.GriffeLoader(
            docstring_parser=griffe.Parser(parser),
            docstring_options=_PARSER_OPTIONS.get(parser, {}),
        )

    @property
    def collection(self) -> griffe.ModulesCollection:
        return self.griffe.modules_collection

    def ensure(self, module: str) -> None:
        if module.split(".", 1)[0] not in self.collection:
            self.griffe.load(module)

    def get(self, path: str):
        """The object at ``module:object.path`` (or a module path)."""
        module, _, object_path = path.partition(":")
        self.ensure(module)
        dotted = f"{module}.{object_path}" if object_path else module
        parent = self.collection[dotted.rsplit(".", 1)[0]] if "." in dotted else None
        obj = self.collection[dotted]
        # A method fetched off an Alias of a class keeps the Alias as its parent,
        # so its path (and anchor) is the public one.
        if isinstance(parent, griffe.Alias) and isinstance(obj, (griffe.Function, griffe.Attribute)):
            obj = griffe.Alias(obj.name, obj, parent=parent)
        if isinstance(obj, griffe.Alias):
            self.ensure(obj.target_path.split(".", 1)[0])
        return obj

    def resolve(self, obj):
        """Resolve an alias chain, loading target modules as needed (None if it can't)."""
        for _ in range(100):
            if not obj.is_alias:
                return obj
            try:
                obj = obj.target
            except griffe.AliasResolutionError as e:
                try:
                    obj = self.get(e.alias.target_path)
                except Exception:
                    return None
            except Exception:
                return None
        return None


# Blueprint --------------------------------------------------------------------


@dataclass
class _Doc:
    name: str
    obj: Any
    members: list[_Doc]
    signature_name: str
    flat: bool


def _object_path(package: str | None, name: str) -> str:
    if package is None:
        return name
    if ":" in package or ":" in name:
        return f"{package}.{name}"
    return f"{package}:{name}"


def _fetch_members(loader: _Loader, opts: Options, obj) -> list[str]:
    if opts.members is not None:
        return opts.members

    options = dict(obj.all_members if opts.include_inherited else obj.members)
    if obj.is_module and obj.exports is not None:
        options = {k: v for k, v in options.items() if v.is_exported}
    if not opts.include_private:
        options = {k: v for k, v in options.items() if not k.startswith("_")}
    if not opts.include_imports and obj.is_module:
        options = {k: v for k, v in options.items() if not v.is_alias}
    if not opts.include_inherited and obj.is_class:
        options = {k: v for k, v in options.items() if v.parent is obj or not v.is_alias}

    # Members whose alias can't be resolved (typing/stdlib imports griffe can't
    # load) are dropped rather than failing the build.
    resolved = {}
    for name, member in options.items():
        if loader.resolve(member) is None:
            continue
        try:
            member.docstring, member.is_attribute, member.is_class, member.is_function
        except Exception:
            continue
        resolved[name] = member
    options = resolved

    if not opts.include_empty:
        options = {k: v for k, v in options.items() if v.docstring is not None}
    if not opts.include_attributes:
        options = {k: v for k, v in options.items() if not v.is_attribute}
    if not opts.include_classes:
        options = {k: v for k, v in options.items() if not v.is_class}
    if not opts.include_functions:
        options = {k: v for k, v in options.items() if not v.is_function}
    if opts.exclude:
        options = {k: v for k, v in options.items() if k not in opts.exclude}

    if opts.member_order == "alphabetical":
        return sorted(options)
    return list(options)


def _blueprint(loader: _Loader, name: str, package: str | None, opts: Options, context: Options | None) -> _Doc:
    if context is not None:
        opts = Options.parse({**context.explicit(), **opts.explicit()})
    path = _object_path(package, name)
    obj = loader.get(path)

    member_raw = dict(opts.member_options or {})
    children = []
    for entry in _fetch_members(loader, opts, obj):
        member = loader.get(_object_path(path, entry.replace(":", ".") if ":" in entry else entry))
        if member.kind is griffe.Kind.MODULE:
            continue
        children.append(
            _blueprint(loader, entry.replace(":", ".") if ":" in entry else entry, path, Options.parse(member_raw), context)
        )
    return _Doc(name=name, obj=obj, members=children, signature_name=opts.signature_name, flat=opts.children == "flat")


# Serialising ------------------------------------------------------------------


def _annotation(anno) -> list | None:
    """Annotation as tokens: strings, and ``{name, path}`` for names."""
    if anno is None:
        return None
    if isinstance(anno, str):
        return [anno]
    tokens: list = []
    for part in anno.iterate(flat=True):
        if isinstance(part, str):
            tokens.append(part)
        elif isinstance(part, griffe.ExprName):
            tokens.append({"name": part.name, "path": part.canonical_path})
        else:
            tokens.append(str(part))
    return tokens


_BUILTIN_TYPES = {
    "bool", "bytes", "complex", "dict", "float", "frozenset", "int", "list",
    "None", "object", "set", "str", "tuple",
}
# What griffe took for a description is really an RST role (`class:`X``).
_RE_ROLE_START = re.compile(r"^(?:[a-z][\w-]*:)+`")


def _return_row(el) -> dict:
    """Row for a Returns/Yields item, undoing griffe's ``name: description`` misreads.

    griffe reads ANY ``word:`` leading a Google return as a name, so
    ``Package: The compiled package.`` (Napoleon's ``type: description``) names the
    value "Package", and ``Mapped :class:`X` object.`` splits at the role's colon,
    naming it "Mapped".
    """
    name, desc, anno = el.name, el.description, el.annotation
    if name and _RE_ROLE_START.match(desc):
        name, desc = "", f"{name} :{desc}"
    elif name:
        base = str(anno).split("[", 1)[0].rsplit(".", 1)[-1] if anno else None
        if name == base or name in _BUILTIN_TYPES:
            name, anno = "", anno or name
    return {"name": name, "description": desc, "annotation": _annotation(anno), "default": None}


def _row(name, description, annotation, default=None) -> dict:
    return {
        "name": name,
        "description": description,
        "annotation": _annotation(annotation),
        "default": None if default is None else str(default),
    }


_PATCHED_TITLES = {"see also", "notes", "warnings"}
_RE_NUMPY_HEADING = re.compile(r"^([\S \t]+)\n-+$\n?", re.MULTILINE)


def _split_sections(text: str) -> list[tuple[str, str]]:
    """``(title, body)`` for each numpydoc-style heading (a line, then dashes)."""
    match = _RE_NUMPY_HEADING.search(text)
    pos = 0
    results = []
    while match is not None:
        if pos == 0 and match.start() > 0:
            results.append(("", text[: match.start()]))
        next_pos = pos + match.end()
        rest = text[next_pos:]
        next_match = _RE_NUMPY_HEADING.search(rest)
        results.append((match.group(1), rest if next_match is None else rest[: next_match.start()]))
        match, pos = next_match, next_pos
    return results


def _transform(sections: list) -> list[tuple[str | None, Any]]:
    """Split text/admonition sections into See Also/Notes/Warnings, as quartodoc.

    Yields ``(title, section)``: a patched section is ``(title, ("patched", kind, text))``.
    """
    out: list = []
    for section in sections:
        if isinstance(section, griffe.DocstringSectionText):
            splits = _split_sections(section.value)
            if not splits:
                out.append(section)
            for title, body in splits:
                kind = title.lower() if title.lower() in _PATCHED_TITLES else "text"
                out.append(("patched", kind, title, body))
        elif isinstance(section, griffe.DocstringSectionAdmonition):
            if section.title.lower() in _PATCHED_TITLES:
                out.append(("patched", section.title.lower(), section.title, section.value.description))
            else:
                out.append(section)
        else:
            out.append(section)
    return out


def _section(section) -> dict | None:
    """One docstring section: its heading (None for plain text) and body."""
    if isinstance(section, tuple):
        _, kind, title, text = section
        heading = title or None
        if kind == "text":
            return {"heading": heading if title else None, "type": "text", "text": text}
        return {"heading": title, "type": "see_also" if kind == "see also" else "text", "text": text}

    title = section.title or section.kind.value
    heading = None if title == "text" else (section.title or section.kind.value.title())
    if isinstance(section, griffe.DocstringSectionText):
        return {"heading": heading, "type": "text", "text": section.value}
    if isinstance(section, (griffe.DocstringSectionParameters, griffe.DocstringSectionOtherParameters)):
        rows = [_row(p.name, p.description, p.annotation, p.default) for p in section.value]
        return {"heading": heading, "type": "table", "style": "parameters", "rows": rows}
    if isinstance(section, griffe.DocstringSectionAttributes):
        rows = [_row(a.name, a.description or "", a.annotation) for a in section.value]
        return {"heading": heading, "type": "table", "style": "attributes", "rows": rows}
    if isinstance(section, (griffe.DocstringSectionReturns, griffe.DocstringSectionYields)):
        return {"heading": heading, "type": "table", "style": "returns", "rows": [_return_row(r) for r in section.value]}
    if isinstance(section, (griffe.DocstringSectionRaises, griffe.DocstringSectionWarns)):
        rows = [_row(None, r.description, r.annotation) for r in section.value]
        return {"heading": heading, "type": "table", "style": "returns", "rows": rows}
    if isinstance(section, griffe.DocstringSectionReceives):
        rows = [_row(r.name, r.description, r.annotation) for r in section.value]
        return {"heading": heading, "type": "table", "style": "returns", "rows": rows}
    if isinstance(section, griffe.DocstringSectionExamples):
        parts = [
            {"code": value} if kind.value == "examples" else {"text": value}
            for kind, value in section.value
        ]
        return {"heading": heading, "type": "examples", "parts": parts}
    if isinstance(section, griffe.DocstringSectionAdmonition):
        return {"heading": heading, "type": "text", "text": section.value.description}
    if isinstance(section, griffe.DocstringSectionDeprecated):
        return {"heading": heading, "type": "text", "text": section.value.description}
    if isinstance(
        section,
        (
            griffe.DocstringSectionFunctions,
            griffe.DocstringSectionClasses,
            griffe.DocstringSectionModules,
            griffe.DocstringSectionTypeAliases,
            griffe.DocstringSectionTypeParameters,
        ),
    ):
        rows = [_row(item.name, item.description, getattr(item, "annotation", None)) for item in section.value]
        return {"heading": heading, "type": "table", "style": "attributes", "rows": rows}
    raise NotImplementedError(f"Unsupported docstring section: {type(section).__name__}")


def _sections(docstring) -> list[dict] | None:
    if docstring is None:
        return None
    return [_section(s) for s in _transform(docstring.parsed)]


def _bases(target) -> list[dict]:
    root = target.path.split(".")[0]
    bases = []
    for base in getattr(target, "bases", []):
        text, path = str(base), getattr(base, "canonical_path", "")
        if path == "object":
            continue
        bases.append(
            {
                "text": text,
                "name": str(getattr(base, "left", base)),
                "path": path,
                "local": path.split(".")[0] == root,
            }
        )
    return bases


def _init_sections(target, docstring) -> list[dict]:
    """``__init__`` sections of a kind the class docstring doesn't have."""
    init = target.members.get("__init__")
    init_doc = getattr(init, "docstring", None)
    if init_doc is None:
        return []
    present = {type(s) for s in docstring.parsed} if docstring is not None else set()
    out = []
    for section in _transform(init_doc.parsed):
        if isinstance(section, tuple):
            # Patched (split) sections are never in `present`; plain text is skipped.
            if section[1] == "text":
                continue
        elif section.kind.value == "text" or type(section) in present:
            continue
        out.append(_section(section))
    return out


def _parameters(obj, roots: set[str]) -> list[dict] | None:
    target = obj.final_target if obj.is_alias else obj
    if target.is_class:
        params = _class_parameters(target, roots)
    elif target.is_function:
        params = list(target.parameters)
    else:
        return None
    if (target.is_class or (target.parent and target.parent.is_class)) and params and params[0].name in {"self", "cls"}:
        params = params[1:]
    return [
        {
            "name": p.name,
            "kind": p.kind.value,
            "default": None if not p.default else str(p.default),
        }
        for p in params
    ]


def _class_parameters(cls, roots: set[str]) -> list:
    """``__init__``'s parameters, when the class defines it or inherits it from
    a documented package.

    An ``__init__`` inherited from the standard library or a dependency (e.g.
    ``Enum``'s ``*args, **kwds``) would otherwise appear only when griffe
    happened to have loaded that module.
    """
    init = cls.all_members.get("__init__")
    if init is None:
        return []
    try:
        owner = init.final_target if init.is_alias else init
    except Exception:
        return []
    if owner.parent.path != cls.path and owner.path.split(".")[0] not in roots:
        return []
    return list(owner.parameters)


# Pydantic models --------------------------------------------------------------

_BASE_MODEL = {"pydantic.BaseModel", "pydantic.main.BaseModel"}
_FIELD = {"pydantic.Field", "pydantic.fields.Field"}
_PRIVATE_ATTR = {"pydantic.PrivateAttr", "pydantic.fields.PrivateAttr"}
_ANNOTATED = {"typing.Annotated", "typing_extensions.Annotated"}
_CLASS_VAR = {"typing.ClassVar", "typing_extensions.ClassVar"}
_GENERATED = "apidoc"


def _path(expr) -> str:
    return expr if isinstance(expr, str) else getattr(expr, "canonical_path", str(expr))


def _literal(expr) -> Any:
    try:
        return ast.literal_eval(str(expr))
    except (ValueError, SyntaxError):
        return None


def _keywords(call) -> dict:
    return {a.name: a.value for a in call.arguments if isinstance(a, griffe.ExprKeyword)}


def _is_model(cls, loader: _Loader, memo: dict[str, bool]) -> bool:
    """Whether ``cls`` subclasses Pydantic's ``BaseModel``. Bases in other
    third-party packages are loaded to find out (not the stdlib or pydantic)."""
    if cls.path not in memo:
        memo[cls.path] = False
        for base in cls.bases:
            path = _path(base)
            root = path.split(".")[0]
            if path in _BASE_MODEL:
                memo[cls.path] = True
                break
            if root == "pydantic" or root in sys.stdlib_module_names:
                continue
            try:
                resolved = loader.resolve(loader.get(path))
            except Exception:
                continue
            if isinstance(resolved, griffe.Class) and _is_model(resolved, loader, memo):
                memo[cls.path] = True
                break
    return memo[cls.path]


def _model_field(attr) -> tuple[Any, Any, dict] | None:
    """A model field's annotation, default (None when required) and ``Field()``
    keywords; None when ``attr`` isn't a field."""
    anno = attr.annotation
    if anno is None or attr.name.startswith("_") or attr.name == "model_config" or "property" in attr.labels:
        return None
    if _path(anno) in _CLASS_VAR:
        return None
    calls = []
    if _path(anno) in _ANNOTATED and isinstance(anno, griffe.ExprSubscript) and isinstance(anno.slice, griffe.ExprTuple):
        anno, *metadata = anno.slice.elements
        calls = [e for e in metadata if isinstance(e, griffe.ExprCall)]
    value = attr.value
    if isinstance(value, griffe.ExprCall):
        calls.append(value)
    if any(_path(c.function) in _PRIVATE_ATTR for c in calls):
        return None
    field = next((c for c in reversed(calls) if _path(c.function) in _FIELD), None)
    kwargs = _keywords(field) if field else {}
    if field is not None and field is value:
        positional = [a for a in field.arguments if not isinstance(a, griffe.ExprKeyword)]
        default = positional[0] if positional else kwargs.get("default")
    else:
        default = value if value is not None else kwargs.get("default")
    if "default_factory" in kwargs:
        default = "<factory>"
    elif default is not None and str(default) == "...":
        default = None
    return anno, default, kwargs


def _model_config(attr) -> dict:
    if isinstance(attr.value, griffe.ExprCall):
        return {name: _literal(value) for name, value in _keywords(attr.value).items()}
    config = _literal(attr.value)
    return config if isinstance(config, dict) else {}


def _pydantic_init(cls, loader: _Loader, memo: dict[str, bool]) -> None:
    """Give a Pydantic model the ``__init__`` Pydantic generates: the inherited
    ``__init__``'s parameters (``BaseModel``'s ``**data``), with a variadic
    keyword replaced by the fields as keyword-only parameters (as
    ``pydantic._internal._signature``). griffe would otherwise show no
    parameters and warn about every field the docstring's ``Args:`` lists."""
    if "__init__" in cls.members or not _is_model(cls, loader, memo):
        return
    try:
        mro = cls.mro()
    except Exception:
        mro = []
    custom = next(
        (base.members["__init__"] for base in mro
         if "__init__" in base.members and not base.members["__init__"].extra[_GENERATED].get("generated")),
        None,
    )
    fields: dict[str, tuple] = {}
    config: dict[str, Any] = {}
    for klass in [*reversed(mro), cls]:
        for name, member in klass.members.items():
            if member.is_alias or not member.is_attribute:
                continue
            if name == "model_config":
                config.update(_model_config(member))
            elif (field := _model_field(member)) is not None:
                fields[name] = field

    present = list(custom.parameters)[1:] if custom else [griffe.Parameter("data", kind=griffe.ParameterKind.var_keyword)]
    merged = {}
    var_kw = None
    for param in present:
        if param.kind is griffe.ParameterKind.var_keyword:
            var_kw = param
        elif _literal(fields.get(param.name, (None, None, {}))[2].get("init")) is not False:
            merged[param.name] = param
    if var_kw is not None:
        for name, (anno, default, kwargs) in fields.items():
            if _literal(kwargs.get("init")) is False:
                continue
            param_name = name
            if config.get("validate_by_alias", True):
                for key in ("alias", "validation_alias"):
                    alias = _literal(kwargs.get(key))
                    if isinstance(alias, str) and alias.isidentifier():
                        param_name = alias
                        break
            if name in merged or param_name in merged:
                continue
            merged[param_name] = griffe.Parameter(
                param_name, annotation=anno, kind=griffe.ParameterKind.keyword_only, default=default
            )
        if config.get("extra") == "allow":
            name = var_kw.name if custom else "extra_data"
            while name in fields:
                name += "_"
            merged[name] = griffe.Parameter(name, kind=griffe.ParameterKind.var_keyword)

    self_param = griffe.Parameter("self", kind=griffe.ParameterKind.positional_or_keyword)
    init = griffe.Function(
        "__init__", parameters=griffe.Parameters(self_param, *merged.values()), lineno=cls.lineno, endlineno=cls.lineno
    )
    init.extra[_GENERATED]["generated"] = True
    cls.set_member("__init__", init)


def _prepare(blueprints: list[_Doc], loader: _Loader, parser: str) -> None:
    """Ready the documented objects before any docstring is parsed: Pydantic
    models get their generated ``__init__`` (parsing checks ``Args:`` against
    it), and Google docstrings their section gaps."""
    memo: dict[str, bool] = {}
    pending = list(blueprints)
    while pending:
        doc = pending.pop()
        pending.extend(doc.members)
        target = loader.resolve(doc.obj)
        if target is None:
            continue
        docstrings = [target.docstring]
        if isinstance(target, griffe.Class):
            _pydantic_init(target, loader, memo)
            docstrings.append(getattr(target.members.get("__init__"), "docstring", None))
        if parser == "google":
            for docstring in filter(None, docstrings):
                docstring.value = _section_gaps(docstring.value)


_RE_SECTION_TITLE = re.compile(r"^(\s*)(\w[\w ]*):\s*$")


def _section_gaps(text: str) -> str:
    """Put a blank line above each Google section title that follows text
    directly: Napoleon reads it as a section, griffe as more text."""
    lines = text.split("\n")
    out: list[str] = []
    fenced = False
    for i, line in enumerate(lines):
        if line.lstrip().startswith("```"):
            fenced = not fenced
        title = None if fenced else _RE_SECTION_TITLE.match(line)
        following = lines[i + 1] if i + 1 < len(lines) else ""
        if (
            title
            and title[2].lower() in _griffe_google._section_kind
            and out
            and out[-1].strip()
            and following.strip()
            and len(following) - len(following.lstrip()) > len(title[1])
        ):
            out.append("")
        out.append(line)
    return "\n".join(out)


def _summary(obj) -> str:
    doc = obj.docstring
    parts = doc.parsed if doc is not None else []
    if parts and isinstance(parts[0], griffe.DocstringSectionText):
        return parts[0].value.split("\n")[0]
    return ""


def _dispname(doc: _Doc) -> str:
    path = doc.obj.path
    if doc.signature_name in {"name", "short"}:
        return doc.obj.name
    if doc.signature_name == "full":
        return path
    return ".".join(path.split(".")[1:])


def _serialise(doc: _Doc, roots: set[str]) -> dict:
    obj = doc.obj
    try:
        target = obj.final_target if obj.is_alias else obj
    except Exception:
        target = None
    is_class = isinstance(target, griffe.Class)
    docstring = obj.docstring
    return {
        "kind": obj.kind.value,
        "name": doc.name,
        "anchor": obj.path,
        "dispname": _dispname(doc),
        "summary": _summary(obj),
        "parameters": _parameters(obj, roots),
        "class": is_class,
        "flat": doc.flat,
        "bases": _bases(target) if is_class else None,
        "sections": _sections(docstring),
        "init_sections": _init_sections(target, docstring) if is_class else [],
        "attributes_section": docstring is not None
        and any(isinstance(s, griffe.DocstringSectionAttributes) for s in docstring.parsed),
        "members": [_serialise(m, roots) for m in doc.members],
    }


# Config expansion (autosummary, extra_members, groups) -------------------------


def _is_namespace_only(mod) -> bool:
    """True for a package with nothing to document but its docstring."""
    return mod.exports is None and not any(
        not member.is_alias and not member.is_module and not name.startswith("_")
        for name, member in mod.members.items()
    )


def _exports(mod) -> set[str] | None:
    """``__all__`` names; a spliced-in ``submodule.__all__`` counts as ``submodule``.

    Neither griffe nor quartodoc expands ``__all__ = [...] + sub.__all__`` (or
    the ``from .sub import *`` that usually goes with it), so those names are
    documented on the submodule's own page instead of the package's.
    """
    if mod.exports is None:
        return None
    names: set[str] = set()
    for item in mod.exports:
        name = item if isinstance(item, str) else getattr(item, "name", str(item))
        target = "" if isinstance(item, str) else mod.imports.get(name, "")
        if target.endswith(".__all__"):
            name = target.removesuffix(".__all__").removeprefix(f"{mod.path}.")
        names.add(name)
    return names


def _walk_modules(mod, rel: str):
    """Yield ``(name relative to the package, entry, namespace-only?)`` per module."""
    exports = _exports(mod)
    submodules = {
        name: member
        for name, member in mod.members.items()
        if not member.is_alias and member.is_module
    }

    entry: dict = {"name": rel}
    if exports is not None:
        entry["include_imports"] = True
        # Submodules named in __all__ get their own entry below.
        if exclude := sorted(exports & submodules.keys()):
            entry["exclude"] = exclude
    yield rel, entry, _is_namespace_only(mod)

    for name in sorted(submodules):
        sub = submodules[name]
        sub_rel = f"{rel}.{name}" if rel else name
        if exports is None:
            if not name.startswith("_"):
                yield from _walk_modules(sub, sub_rel)
        elif name in exports:
            # `from .x import x`: at runtime __all__'s `x` is the object, which
            # griffe hides behind the submodule, so document just that object.
            if mod.imports.get(name) == f"{sub.path}.{name}":
                yield sub_rel, {"name": sub_rel, "members": [name]}, False
            else:
                yield from _walk_modules(sub, sub_rel)


def _expand_autosummary(layout: dict, loader: _Loader, *, complete: bool) -> None:
    default = layout["package"]
    covered = set()
    for section in layout["sections"]:
        roots = section.pop("autosummary", None)
        if roots is None:
            continue
        contents = section.setdefault("contents", [])
        for root in roots:
            root = {"name": root} if isinstance(root, str) else root
            package = root.get("package", default)
            name = root.get("name", "")
            loader.ensure(package)
            pkg = loader.collection[package]
            for rel, entry, _ in _walk_modules(pkg[name] if name else pkg, name):
                if package == default:
                    covered.add(rel)
                if not rel:
                    # The package itself: named with no package prefix.
                    entry = {**entry, "name": package, "package": None}
                elif package != default:
                    entry = {**entry, "package": package}
                contents.append(entry)

    if complete:
        loader.ensure(default)
        missing = [
            rel
            for rel, _, namespace_only in _walk_modules(loader.collection[default], "")
            if rel and not namespace_only and rel not in covered
        ]
        if missing:
            sys.exit(f"Add these modules to a section's autosummary: {', '.join(missing)}")


def _expand_extra_members(layout: dict, loader: _Loader) -> None:
    for section in layout["sections"]:
        for entry in section.get("contents", []):
            if not isinstance(entry, dict) or "extra_members" not in entry:
                continue
            extra = entry.pop("extra_members")
            package = entry.get("package") or layout["package"]
            loader.ensure(package)
            mod = loader.collection[package][entry["name"]]
            entry["members"] = sorted((_exports(mod) or set()) | set(extra))


def _groups(page: str, doc: dict, groups: list[dict]) -> list[dict]:
    """Expand a page's ``groups`` (``"..."`` -> the members in no group), checking them."""
    names = [m["anchor"].rsplit(".", 1)[-1] for m in _ordered_members(doc)]
    listed = [name for g in groups for name in g["members"] if name != "..."]
    if unknown := [name for name in listed if name not in names]:
        sys.exit(f"{page}: groups list members it does not document: {', '.join(unknown)}")
    rest = [name for name in names if name not in listed]
    if rest and not any("..." in g["members"] for g in groups):
        sys.exit(f"{page}: members in no group (add them, or '...'): {', '.join(rest)}")
    return [
        {"title": g["title"], "members": [n for name in g["members"] for n in (rest if name == "..." else [name])]}
        for g in groups
    ]


def _ordered_members(doc: dict) -> list[dict]:
    """A page's members in render order: attributes, classes, then functions."""
    members = doc["members"]
    by_kind = {kind: [m for m in members if _member_kind(m) == kind] for kind in ("attribute", "class", "function")}
    if doc["attributes_section"]:
        by_kind["attribute"] = []
    return by_kind["attribute"] + by_kind["class"] + by_kind["function"]


def _member_kind(doc: dict) -> str:
    return "class" if doc["class"] else doc["kind"]


# Build ------------------------------------------------------------------------


def _documented_roots(layout: dict, preload: tuple[str, ...]) -> set[str]:
    """Top-level packages the layout documents (by default or per section/entry)."""
    names = [layout["package"], *preload]
    for section in layout["sections"]:
        names.append(section.get("package"))
        for entry in section.get("contents", []):
            if isinstance(entry, dict):
                names.append(entry["name"] if entry.get("package", "") is None else entry.get("package"))
    return {name.split(".")[0] for name in names if name}


_LAYOUT_KEYS = {"package", "parser", "title", "options", "sections"}


def build(config: str = "api.yml", *, complete: bool = False, preload: tuple[str, ...] = ()) -> None:
    """Write ``reference/api.json`` for the API layout in ``config``.

    ``complete`` checks the ``autosummary`` sections cover the whole package.
    ``preload`` modules are loaded (and their aliases resolved) before anything
    else, for packages split over several source roots or re-exporting through
    ``import *``.
    """
    with open(config, encoding="utf-8") as f:
        layout = yaml.safe_load(f)
    if unknown := set(layout) - _LAYOUT_KEYS:
        sys.exit(f"{config}: unsupported keys: {', '.join(sorted(unknown))}")

    loader = _Loader(layout.get("parser", "numpy"))
    for module in preload:
        try:
            loader.griffe.load(module)
        except Exception as e:
            print(f"apidoc: could not preload {module}: {e}", file=sys.stderr)
    if preload:
        loader.griffe.resolve_aliases(implicit=True, external=False)

    _expand_autosummary(layout, loader, complete=complete)
    _expand_extra_members(layout, loader)

    top = Options.parse(layout.get("options"))
    roots = _documented_roots(layout, preload)
    sections = []
    entries = []
    for section in layout["sections"]:
        if unknown := set(section) - {"title", "subtitle", "desc", "contents", "options", "package"}:
            sys.exit(f"Unsupported section keys: {', '.join(sorted(unknown))}")
        package = section.get("package", layout["package"])
        context = Options.parse(section["options"]) if section.get("options") else (top if layout.get("options") else None)
        page_names = []
        for entry in section.get("contents", []):
            entry = {"name": entry} if isinstance(entry, str) else dict(entry)
            if entry.pop("kind", "auto") != "auto":
                sys.exit(f"Unsupported content kind in {entry.get('name')}")
            name = entry.pop("name")
            entry_package = entry.pop("package", package)
            groups = entry.pop("groups", None)
            opts = Options.parse(entry)
            entries.append((name, _blueprint(loader, name, entry_package, opts, context), groups))
            page_names.append(name)
        sections.append(
            {
                "title": section.get("title"),
                "subtitle": section.get("subtitle"),
                "desc": section.get("desc"),
                "pages": page_names,
            }
        )

    _prepare([blueprint for _, blueprint, _ in entries], loader, layout.get("parser", "numpy"))
    pages: dict[str, dict] = {}
    for name, blueprint, groups in entries:
        doc = _serialise(blueprint, roots)
        pages[name] = {"docs": [doc], "groups": _groups(name, doc, groups) if groups else None}

    out_dir = Path("reference")
    out_dir.mkdir(parents=True, exist_ok=True)
    data = {
        "version": SCHEMA_VERSION,
        "package": layout["package"],
        "title": layout.get("title", "Function reference"),
        "sections": sections,
        "pages": pages,
    }
    (out_dir / "api.json").write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(
        f"griffe: {_griffe_warnings.count} warning(s) in {len(_griffe_warnings.files)} file(s)",
        file=sys.stderr,
    )
