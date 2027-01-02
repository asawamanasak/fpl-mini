"""verify_local.py must never report a check as passed when it failed or could not run (audit Med #32)."""
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import verify_local  # noqa: E402

CSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'self\' \'unsafe-inline\'">'


class VerifyLocalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name

    def write(self, rel, text):
        with open(os.path.join(self.dir, rel), 'w', encoding='utf-8') as f:
            f.write(text)

    def test_csp_missing_tag_and_missing_page_are_both_problems(self):
        self.write('good.html', f'<head>{CSP}</head>')
        self.write('bad.html', '<head></head>')
        self.assertEqual(verify_local.csp_problems(self.dir, ['good.html']), [])
        problems = verify_local.csp_problems(self.dir, ['good.html', 'bad.html', 'gone.html'])
        self.assertEqual(len(problems), 2)
        self.assertIn('bad.html', problems[0])
        self.assertIn('gone.html is missing', problems[1])

    def test_landing_page(self):
        self.assertEqual(verify_local.landing_problems(self.dir), ['index.html is missing'])
        self.write('index.html', ' '.join(verify_local.LANDING_MARKERS))
        self.assertEqual(verify_local.landing_problems(self.dir), [])
        self.write('index.html', ' '.join(m for m in verify_local.LANDING_MARKERS if m != 'line.me'))
        self.assertEqual(len(verify_local.landing_problems(self.dir)), 1)

    def test_sitemap_must_not_show_checkout_or_private_leagues(self):
        cfg = {'1': {'visibility': 'showcase'}, '2': {'visibility': 'private'}}
        self.assertEqual(verify_local.sitemap_problems(self.dir, cfg), ['sitemap.xml is missing'])
        self.write('sitemap.xml', '<loc>https://x/1/</loc>')
        self.assertEqual(verify_local.sitemap_problems(self.dir, cfg), [])
        self.write('sitemap.xml', '<loc>https://x/1/</loc><loc>https://x/2/</loc><loc>https://x/pay/</loc>')
        self.assertEqual(len(verify_local.sitemap_problems(self.dir, cfg)), 2)

    @unittest.skipUnless(verify_local.find_chrome(), 'Chrome is not installed')
    def test_pages_report_console_errors_and_missing_files(self):
        pages = {
            'ok.html': "<script>console.log('fine'); console.warn('careful')</script>",
            'console.html': "<script>console.error('broken data')</script>",
            'throws.html': '<script>nothing.here()</script>',
            'promise.html': "<script>Promise.reject(new Error('lost'))</script>",
            'missing.html': '<script src="gone.js"></script>',
        }
        for name, script in pages.items():
            # An icon link, as on the real pages: without one Chrome sometimes asks for /favicon.ico
            self.write(name, f'<!DOCTYPE html><html><head>{CSP}<link rel="icon" href="data:,"></head><body>{script}</body></html>')
        found = dict(verify_local.page_problems(verify_local.find_chrome(), self.dir, [*pages, 'nopage.html']))
        self.assertEqual(found['ok.html'], [])
        for name, text in {'console.html': 'broken data', 'throws.html': 'nothing is not defined', 'promise.html': 'lost',
                           'missing.html': 'missing file: /gone.js', 'nopage.html': 'missing file: /nopage.html'}.items():
            self.assertIn(text, ' '.join(found[name]), name)

    def test_without_chrome_the_verdict_is_not_healthy(self):
        code = "import sys, verify_local; verify_local.find_chrome = lambda: None; sys.argv = ['verify_local.py', '--check-only']; verify_local.main()"
        res = subprocess.run([sys.executable, '-c', code], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(res.returncode, 1, res.stdout[-800:])
        self.assertIn('the pages are NOT verified', res.stdout)
        self.assertNotIn('100% HEALTHY', res.stdout)


if __name__ == '__main__':
    unittest.main()
