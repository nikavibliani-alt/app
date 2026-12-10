"""GitHub job logs are public: no script may print guest names, phones, emails, codes or raw replies."""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPTS = ['minihotel_reservation_sync.py', 'whatsapp_automation.py', 'whatsapp_checkin_ready.py']
FORBIDDEN = re.compile(
    r"\{(guest|phone|email|name|nameRoman|contact)\b[^}]*\}"          # f-string fields with personal data
    r"|\.get\(['\"](guest|phone|email|name|nameRoman|contact|firstName|lastName)['\"]"
    r"|\b(resp|r|response)\.text\[")                                   # raw page or API replies


class NoGuestDetailsInLogs(unittest.TestCase):
    def test_prints(self):
        bad = []
        for name in SCRIPTS:
            for n, line in enumerate((ROOT / name).read_text().splitlines(), 1):
                code = line.strip()
                if code.startswith(('print(', 'logging.', 'logger.')) and FORBIDDEN.search(code):
                    if 'GitHub dispatch' in code:   # an error from GitHub about our own request
                        continue
                    bad.append(f'{name}:{n}: {code[:110]}')
        self.assertEqual(bad, [])

    def test_labels_carry_no_guest_name(self):
        for name in ('whatsapp_automation.py', 'whatsapp_checkin_ready.py'):
            for line in (ROOT / name).read_text().splitlines():
                if re.match(r'\s*label\s*=', line):
                    self.assertNotRegex(line, r'\{(guest|name|phone)\}', name)


if __name__ == '__main__':
    unittest.main()
