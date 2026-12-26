# Shows the values of a Syndrom program in LLDB: a text as a text, a list and a map with their items, `some 5` and `none`.
# The extension loads it by itself. In LLDB: command script import synd_lldb.py
import lldb

# So much of a text and so many items are shown: a value that has no sense yet may claim to have billions.
TEXT_BYTES = 4096
ITEMS = 10000


def number(value, name):
    return value.GetChildMemberWithName(name).GetValueAsSigned(0)


def raw(value):
    return value.GetNonSyntheticValue()


def text_summary(value, _):
    it = raw(value)
    size = number(it, "len")
    if size <= 0:
        return '""'
    error = lldb.SBError()
    start = it.GetChildMemberWithName("data").GetValueAsUnsigned(0)
    found = it.GetProcess().ReadMemory(start, min(size, TEXT_BYTES), error)
    if not error.Success():
        return "?"
    text = found.decode("utf-8", "replace").replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\t", "\\t")
    return '"%s"%s' % (text, "..." if size > TEXT_BYTES else "")


def shown(value):
    """What stands for a value inside of another one."""
    return value.GetSummary() or value.GetValue() or "{...}"


def entry_summary(value, _):
    it = raw(value)
    held = it.GetChildMemberWithName("value")
    key = shown(it.GetChildMemberWithName("key"))
    return "%s -> %s" % (key, shown(held)) if held.IsValid() else key


def length_summary(value, _):
    it = raw(value)
    all_ = it.GetChildMemberWithName("all")
    return "len %d" % number(all_ if all_.IsValid() else it, "len")


class Items:
    """The items of a list, a map or a set, which lie one after another."""

    def __init__(self, value, _):
        self.value = value
        self.update()

    def update(self):
        it = raw(self.value)
        all_ = it.GetChildMemberWithName("all")
        it = all_ if all_.IsValid() else it
        data = it.GetChildMemberWithName("data")
        self.data = data if data.IsValid() else it.GetChildMemberWithName("entries")
        self.count = max(0, min(number(it, "len"), ITEMS))
        return False

    def num_children(self):
        return self.count

    def has_children(self):
        return True

    def get_child_index(self, name):
        try:
            return int(name.strip("[]"))
        except ValueError:
            return -1

    def get_child_at_index(self, at):
        if at < 0 or at >= self.count:
            return None
        type_ = self.data.GetType().GetPointeeType()
        return self.data.CreateChildAtOffset("[%d]" % at, at * type_.GetByteSize(), type_)


def is_enum(type_, _):
    """An enumeration whose variants hold values is a union that begins with a mark."""
    it = type_.GetCanonicalType()
    return it.GetTypeClass() == lldb.eTypeClassUnion and it.GetNumberOfFields() > 0 and it.GetFieldAtIndex(0).GetName() == "tag"


def variant_of(value):
    """The name of the variant that the value is, and what it holds."""
    it = raw(value)
    tag = it.GetChildMemberWithName("tag")
    if tag.GetNumChildren() == 0:
        name = tag.GetValue() or "?"
        return name, it.GetChildMemberWithName(name)
    # An address that is null in the empty variant, and is called after it.
    empty = tag.GetChildAtIndex(0)
    if empty.GetValueAsUnsigned(0) == 0:
        return empty.GetName(), lldb.SBValue()
    held = it.GetChildAtIndex(1)
    return held.GetName(), held


def enum_summary(value, _):
    name, held = variant_of(value)
    count = held.GetNumChildren() if held.IsValid() else 0
    if count == 0:
        return name
    parts = [held.GetChildAtIndex(at) for at in range(count)]
    if count == 1:
        return "%s %s" % (name, shown(parts[0]))
    return "%s(%s)" % (name, ", ".join("%s: %s" % (part.GetName(), shown(part)) for part in parts))


class Variant:
    """What the variant holds that the value is."""

    def __init__(self, value, _):
        self.value = value
        self.update()

    def update(self):
        _, held = variant_of(self.value)
        self.held = held
        return False

    def num_children(self):
        return self.held.GetNumChildren() if self.held.IsValid() else 0

    def has_children(self):
        return self.num_children() > 0

    def get_child_index(self, name):
        return self.held.GetIndexOfChildWithName(name)

    def get_child_at_index(self, at):
        return self.held.GetChildAtIndex(at)


def target_of(value):
    """The value on the heap that a `box`, a `shared` or a `mutex` leads to."""
    it = raw(value)
    data = it.GetChildMemberWithName("data")
    if not data.IsValid():
        data = it.GetChildMemberWithName("core")
    to = data.Dereference()
    inner = to.GetChildMemberWithName("value")
    # A `weak` may outlive its value.
    if to.GetChildMemberWithName("weaks").IsValid() and number(to, "count") == 0:
        return None
    return inner if to.GetChildMemberWithName("weaks").IsValid() or to.GetChildMemberWithName("refs").IsValid() else to


def target_summary(value, _):
    to = target_of(value)
    return "gone" if to is None else shown(to)


class Target:
    def __init__(self, value, _):
        self.value = value
        self.update()

    def update(self):
        self.to = target_of(self.value)
        return False

    def num_children(self):
        return 0 if self.to is None else 1

    def has_children(self):
        return True

    def get_child_index(self, name):
        return 0 if name == "value" else -1

    def get_child_at_index(self, at):
        if at != 0 or self.to is None:
            return None
        return self.to.CreateValueFromAddress("value", self.to.GetLoadAddress(), self.to.GetType())


def __lldb_init_module(debugger, _):
    def run(line):
        debugger.HandleCommand(line)

    # `-e` leaves the items to be opened.
    def add(names, summary, items=None):
        run('type summary add -w syndrom %s -x "%s" -F %s.%s' % ("-e" if items else "", names, __name__, summary))
        if items:
            run('type synthetic add -w syndrom -x "%s" -l %s.%s' % (names, __name__, items))

    add("^str$", "text_summary")
    add("^(list|map|set)<.*>$", "length_summary", "Items")
    add("^_Entry<.*>$", "entry_summary")
    add("^(box|locked|shared|weak|mutex)<.*>$", "target_summary", "Target")
    run("type summary add -w syndrom -e --recognizer-function -F %s.enum_summary %s.is_enum" % (__name__, __name__))
    run("type synthetic add -w syndrom --recognizer-function -l %s.Variant %s.is_enum" % (__name__, __name__))
    run("type category enable syndrom")
