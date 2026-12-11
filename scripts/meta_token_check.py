"""Asks Meta whether the Meta (WhatsApp) token is valid.

Read-only: it sends no message. GitHub job logs are public, so it prints only public facts (app, type,
valid, issue and expiry dates, permission names, quality rating), never the token. The issue date tells a
new token from an old one. Run by the "Pricing Check (read-only)" workflow with check = metatoken.
"""
import json
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

GRAPH = 'https://graph.facebook.com/v19.0'


def _get(url):
    with urllib.request.urlopen(url, timeout=20) as r:
        return json.load(r)


def _when(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime('%Y-%m-%d %H:%M UTC') if ts else 'unknown'


def _why(e):
    """A short reason that cannot contain the token (an HTTPError's url holds it, so it is never shown)."""
    if isinstance(e, urllib.error.HTTPError):
        return f'HTTP {e.code}'
    return type(e).__name__


def report(token, phone_id='', get=_get):
    """(lines to print, ok). `get(url)` returns parsed JSON; it is injected so tests need no network."""
    if not token:
        return ['META_ACCESS_TOKEN: MISSING'], False
    q = urllib.parse.urlencode({'input_token': token, 'access_token': token})
    try:
        d = get(f'{GRAPH}/debug_token?{q}')['data']
    except Exception as e:  # noqa: BLE001
        return [f'Meta refused or did not answer ({_why(e)})'], False
    valid = bool(d.get('is_valid'))
    lines = [
        f'valid: {valid}',
        f"app: {d.get('application')}",
        f"type: {d.get('type')}",
        f"issued: {_when(d.get('issued_at'))}",
        f"expires: {'never' if not d.get('expires_at') else _when(d.get('expires_at'))}",
        'permissions: ' + ', '.join(sorted(d.get('scopes') or [])),
    ]
    if valid and phone_id:
        try:
            p = get(f'{GRAPH}/{urllib.parse.quote(str(phone_id))}?' + urllib.parse.urlencode(
                {'fields': 'quality_rating,verified_name', 'access_token': token}))
            lines.append(f"phone number readable: yes (quality {p.get('quality_rating')})")
        except Exception as e:  # noqa: BLE001
            lines.append(f'phone number readable: no ({_why(e)})')
            valid = False
    return lines, valid
