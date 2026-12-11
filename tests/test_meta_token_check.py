"""The Meta token check asks Meta whether a token is valid. GitHub job logs are public, so it must never
print the token, and it must never send a message (it only reads)."""
import pathlib
import sys
import unittest
import urllib.error

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'scripts'))

import meta_token_check as M  # noqa: E402

TOKEN = 'EAAFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE'
NEW_ISSUED = 1797013620      # 2026-12-11 18:27 UTC


def meta_says(valid=True, issued=NEW_ISSUED, expires=0, scopes=('whatsapp_business_messaging', 'public_profile')):
    def get(url):
        if '/debug_token' in url:
            return {'data': {'is_valid': valid, 'application': 'SleepyPMS', 'type': 'SYSTEM_USER',
                             'issued_at': issued, 'expires_at': expires, 'scopes': list(scopes)}}
        return {'quality_rating': 'GREEN', 'verified_name': 'Maxela Apartments'}
    return get


class MetaTokenCheck(unittest.TestCase):
    def test_valid_token_is_reported_with_its_issue_date(self):
        lines, ok = M.report(TOKEN, '123', get=meta_says())
        text = '\n'.join(lines)
        self.assertTrue(ok)
        self.assertIn('valid: True', text)
        self.assertIn('issued: 2026-12-11 18:27 UTC', text)     # tells the new token from the old one
        self.assertIn('expires: never', text)
        self.assertIn('whatsapp_business_messaging', text)
        self.assertIn('phone number readable: yes', text)

    def test_the_token_is_never_printed(self):
        lines, _ = M.report(TOKEN, '123', get=meta_says())
        self.assertNotIn(TOKEN, '\n'.join(lines))
        self.assertNotIn(TOKEN[:12], '\n'.join(lines))

    def test_a_revoked_token_fails(self):
        lines, ok = M.report(TOKEN, '123', get=meta_says(valid=False))
        self.assertFalse(ok)
        self.assertIn('valid: False', '\n'.join(lines))

    def test_meta_refusing_the_token_fails_without_leaking_it(self):
        def get(url):
            raise urllib.error.HTTPError(url + '?access_token=' + TOKEN, 400, 'Bad Request', {}, None)
        lines, ok = M.report(TOKEN, '123', get=get)
        self.assertFalse(ok)
        self.assertIn('400', '\n'.join(lines))
        self.assertNotIn(TOKEN, '\n'.join(lines))

    def test_missing_token_fails(self):
        lines, ok = M.report('', '123', get=meta_says())
        self.assertFalse(ok)
        self.assertIn('MISSING', '\n'.join(lines))

    def test_only_reads_never_posts(self):
        calls = []
        base = meta_says()

        def get(url):
            calls.append(url)
            return base(url)
        M.report(TOKEN, '123', get=get)
        self.assertTrue(all('/messages' not in u for u in calls))
        self.assertTrue(calls)


if __name__ == '__main__':
    unittest.main()
