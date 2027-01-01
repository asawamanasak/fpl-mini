#!/usr/bin/env python3
"""Email a text file to the admin through Resend. Usage: send_alert_email.py <subject> <text-file>"""

import json
import os
import sys
import urllib.request

subject, text_path = sys.argv[1:3]
api_key = os.environ.get("RESEND_API_KEY")
recipient = os.environ.get("ADMIN_NOTIFY_EMAIL")
if not api_key or not recipient:
    print("Notice: RESEND_API_KEY / ADMIN_NOTIFY_EMAIL not configured; email skipped.")
    sys.exit(0)

with open(text_path, "r", encoding="utf-8") as f:
    text = f.read()
req = urllib.request.Request(
    "https://api.resend.com/emails",
    data=json.dumps({
        "from": "FPLSaWaDiKa Alert <noreply@fplsawadika.com>",
        "to": [recipient],
        "subject": subject,
        "text": text,
    }).encode("utf-8"),
    headers={
        "Authorization": "Bearer " + api_key,
        "Content-Type": "application/json",
        "User-Agent": "FPLSaWaDiKa-Actions-Alert/1.0",
    },
    method="POST",
)
try:
    urllib.request.urlopen(req, timeout=10)
except Exception as exc:
    print("Warning: alert email not sent:", exc)
