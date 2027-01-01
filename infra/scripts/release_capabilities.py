"""The release capabilities an environment enables: one closed list, and what a release must hold to read their data.

A release that writes a new kind of data is deployed with its capability off and enabled later. The
API's own list is RELEASE_CAPABILITIES in apps/api/src/common/release-capabilities.ts; it stops at
boot on a name it does not know. test_release_capabilities holds the lists equal, Terraform's too.
Absent from a release, no setting reaches the API and every capability is off.
"""
import re
from pooler import SafeFailure

ENABLED_CAPABILITIES_ENV = 'ENABLED_CAPABILITIES'
# Keep each marker in every source whose API and web can read what the capability writes.
CAPABILITY_MARKERS = {'natural_gas_v31': 'infra/config/release-capabilities/natural-gas-v31'}


def settings_by_name(items):
    """A container's settings by name. A name given twice has no one value to check."""
    items = items or []
    names = [item.get('name') for item in items]
    if len(set(names)) != len(names):
        raise SafeFailure('The live app holds a setting twice; refused.')
    return dict(zip(names, items))


def validate_capabilities(release):
    """The optional field: known names, each once, at least one. Nothing enabled is the field left out."""
    if 'enabled_capabilities' not in release:
        return None
    names = release['enabled_capabilities']
    if (not isinstance(names, list) or not names or any(not isinstance(name, str) for name in names)
            or set(names) - set(CAPABILITY_MARKERS) or len(set(names)) != len(names)):
        raise SafeFailure('Enabled capabilities must be a list of known names, each once; leave the field out to enable none.')
    return names


def capabilities_environment(release):
    names = validate_capabilities(release)
    return {} if names is None else {ENABLED_CAPABILITIES_ENV: {'value': ','.join(names)}}


def verify_capabilities_environment(items, release, kind):
    """The live app holds exactly the release's setting, as a plain value, and the web none."""
    expected = capabilities_environment(release) if kind == 'api' else {}
    actual = [item for item in items if item.get('name') == ENABLED_CAPABILITIES_ENV]
    if len(actual) != len(expected) or any(
            item.get('value') != expected[ENABLED_CAPABILITIES_ENV]['value'] or item.get('secretRef') not in (None, '')
            for item in actual):
        raise SafeFailure('Enabled capabilities differ from the reviewed release.')


def live_capabilities(env):
    """The release field from the live API's settings by name, or None when it enables nothing."""
    item = env.get(ENABLED_CAPABILITIES_ENV)
    if item is None:
        return None
    if item.get('secretRef') not in (None, '') or not isinstance(item.get('value'), str):
        raise SafeFailure('Live enabled capabilities must be a plain value; refused.')
    # The API reads an empty value as nothing enabled.
    if item['value'] == '':
        return None
    try:
        return validate_capabilities({'enabled_capabilities': item['value'].split(',')})
    except SafeFailure:
        raise SafeFailure('Live enabled capabilities are malformed or unknown; refused.') from None


def refuse_dropped_capabilities(env, release):
    """A manifest written before a capability was enabled would turn it off without a word."""
    dropped = [name for name in live_capabilities(env) or [] if name not in (validate_capabilities(release) or [])]
    if dropped:
        raise SafeFailure('This release turns off ' + ', '.join(dropped) + ', which is live. Export the manifest again, '
                          'or use --ack-disable-capability after reading runbook 18.')


def holds_marker(sha, marker, read_git):
    return marker.encode() in read_git('ls-tree', '-r', '-z', '--name-only', sha, '--', marker).split(b'\0')


def refuse_older_reader(source, target, what, read_git):
    """Turned off again, a capability's data stays, and only the marker of what is served still says so."""
    if source == target:
        return
    # A source that cannot be named may have been any: the target must then read everything.
    unknown = not (isinstance(source, str) and re.fullmatch(r'[a-f0-9]{40}', source))
    lost = [name for name, marker in CAPABILITY_MARKERS.items()
            if (unknown or holds_marker(source, marker, read_git)) and not holds_marker(target, marker, read_git)]
    if lost:
        raise SafeFailure(what + ' may have written ' + ', '.join(lost) + ', which the release to deploy does not declare '
                          'it can read. Only if none was ever written here, use --ack-older-reader (runbook 18).')


def refuse_unreadable(sha, names, what, read_git):
    """`what` serves the source `sha`: it must declare that it reads the data of every capability in `names`."""
    if names and not (isinstance(sha, str) and re.fullmatch(r'[a-f0-9]{40}', sha)):
        raise SafeFailure(what + ' names no full source SHA; nothing was changed.')
    missing = sorted(name for name in names if not holds_marker(sha, CAPABILITY_MARKERS[name], read_git))
    if missing:
        raise SafeFailure(what + ' (' + sha[:8] + ') cannot read what ' + ', '.join(missing) + ' writes. '
                          'Deploy a release that can with it off, then enable it (runbook 18). Nothing was changed.')


def unreadable_capabilities(env, sha, read_git):
    """The enabled capabilities whose data the source `sha` does not declare it can read."""
    return [name for name in live_capabilities(env) or [] if not holds_marker(sha, CAPABILITY_MARKERS[name], read_git)]
