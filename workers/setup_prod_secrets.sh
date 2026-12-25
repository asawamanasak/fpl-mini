#!/usr/bin/env bash
set -euo pipefail

# Zero-leak Production Secrets Setup for Cloudflare Worker (fpl-live-relay)
# Prompts interactively using hidden input (`read -rsp` for keys) and pipes directly to `wrangler secret put`.
# Never prints secrets, never writes them to disk, and skips any prompt left blank.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "============================================================"
echo " FPLSaWaDiKa — Cloudflare Worker Production Secrets Setup"
echo " Worker: fpl-live-relay (directory: $SCRIPT_DIR)"
echo " Leave any prompt blank and press Enter to skip that secret."
echo "============================================================"
echo ""

put_secret() {
  local name="$1"
  local value="$2"
  printf '%s' "$value" | npx wrangler secret put "$name"
  echo "  [OK] Updated $name"
}

# 1. ADMIN_SESSION_SECRET
read -r -p "Auto-generate a 32-byte hex ADMIN_SESSION_SECRET? [Y/n]: " gen_sess
if [[ -z "$gen_sess" || "$gen_sess" =~ ^[Yy]$ ]]; then
  sess_val="$(openssl rand -hex 32)"
  put_secret "ADMIN_SESSION_SECRET" "$sess_val"
  unset sess_val
else
  read -rsp "Enter ADMIN_SESSION_SECRET (leave blank to skip): " sess_val; echo ""
  if [[ -n "$sess_val" ]]; then
    put_secret "ADMIN_SESSION_SECRET" "$sess_val"
  else
    echo "  [SKIP] ADMIN_SESSION_SECRET"
  fi
  unset sess_val
fi

# 2. RESEND_API_KEY
read -rsp "Enter RESEND_API_KEY (re_..., leave blank to skip): " resend_val; echo ""
if [[ -n "$resend_val" ]]; then
  put_secret "RESEND_API_KEY" "$resend_val"
else
  echo "  [SKIP] RESEND_API_KEY"
fi
unset resend_val

# 3. ADMIN_NOTIFY_EMAIL
read -r -p "Enter ADMIN_NOTIFY_EMAIL (e.g. you@fplsawadika.com, leave blank to skip): " admin_email_val
if [[ -n "$admin_email_val" ]]; then
  put_secret "ADMIN_NOTIFY_EMAIL" "$admin_email_val"
else
  echo "  [SKIP] ADMIN_NOTIFY_EMAIL"
fi
unset admin_email_val

# 4. EMAIL_FROM
read -r -p "Enter EMAIL_FROM (e.g. FPLSaWaDiKa <noreply@fplsawadika.com>, leave blank to skip): " email_from_val
if [[ -n "$email_from_val" ]]; then
  put_secret "EMAIL_FROM" "$email_from_val"
else
  echo "  [SKIP] EMAIL_FROM"
fi
unset email_from_val

# 5. PROMPTPAY_ID (optional if using Static QR from /admin)
read -rsp "Enter PROMPTPAY_ID (optional if Static QR uploaded in /admin, leave blank to skip): " pp_val; echo ""
if [[ -n "$pp_val" ]]; then
  put_secret "PROMPTPAY_ID" "$pp_val"
else
  echo "  [SKIP] PROMPTPAY_ID"
fi
unset pp_val

# 6. TURNSTILE_SECRET_KEY (optional)
read -rsp "Enter TURNSTILE_SECRET_KEY (optional, leave blank to skip): " ts_val; echo ""
if [[ -n "$ts_val" ]]; then
  put_secret "TURNSTILE_SECRET_KEY" "$ts_val"
else
  echo "  [SKIP] TURNSTILE_SECRET_KEY"
fi
unset ts_val

# 7. ADMIN_SECRET_KEY
read -rsp "Enter ADMIN_SECRET_KEY (Passkey for /admin, leave blank to skip): " adm_key_val; echo ""
if [[ -n "$adm_key_val" ]]; then
  put_secret "ADMIN_SECRET_KEY" "$adm_key_val"
else
  echo "  [SKIP] ADMIN_SECRET_KEY"
fi
unset adm_key_val

# 8. GITHUB_DISPATCH_TOKEN (for Cron */15 & /admin Trigger Sync)
read -rsp "Enter GITHUB_DISPATCH_TOKEN (Fine-Grained PAT Actions:Write, leave blank to skip): " gh_tok_val; echo ""
if [[ -n "$gh_tok_val" ]]; then
  put_secret "GITHUB_DISPATCH_TOKEN" "$gh_tok_val"
else
  echo "  [SKIP] GITHUB_DISPATCH_TOKEN"
fi
unset gh_tok_val

# 9. LEAGUE_ADMIN_SESSION_SECRET (for per-league mini-game admin JWT/HMAC)
read -r -p "Auto-generate a 32-byte hex LEAGUE_ADMIN_SESSION_SECRET? [y/N]: " gen_lg_sess
if [[ "$gen_lg_sess" =~ ^[Yy]$ ]]; then
  lg_sess_val="$(openssl rand -hex 32)"
  put_secret "LEAGUE_ADMIN_SESSION_SECRET" "$lg_sess_val"
  unset lg_sess_val
else
  read -rsp "Enter LEAGUE_ADMIN_SESSION_SECRET (leave blank to skip): " lg_sess_val; echo ""
  if [[ -n "$lg_sess_val" ]]; then
    put_secret "LEAGUE_ADMIN_SESSION_SECRET" "$lg_sess_val"
  else
    echo "  [SKIP] LEAGUE_ADMIN_SESSION_SECRET"
  fi
  unset lg_sess_val
fi

# 10. PROMPTPAY_ACCOUNT_NAME (optional fallback when PROMPTPAY_ID is set)
read -r -p "Enter PROMPTPAY_ACCOUNT_NAME (optional, leave blank to skip): " pp_name_val
if [[ -n "$pp_name_val" ]]; then
  put_secret "PROMPTPAY_ACCOUNT_NAME" "$pp_name_val"
else
  echo "  [SKIP] PROMPTPAY_ACCOUNT_NAME"
fi
unset pp_name_val

# 11. ADMIN_EMAILS (comma-separated allowlist for Cloudflare Zero Trust /admin)
read -r -p "Enter ADMIN_EMAILS (comma-separated emails for Zero Trust /admin, leave blank to skip): " admin_emails_val
if [[ -n "$admin_emails_val" ]]; then
  put_secret "ADMIN_EMAILS" "$admin_emails_val"
else
  echo "  [SKIP] ADMIN_EMAILS"
fi
unset admin_emails_val

# 12. SLIP_VERIFY_PROVIDER (optional: slipok | easyslip | slip2go)
read -r -p "Enter SLIP_VERIFY_PROVIDER (slipok, easyslip, slip2go — leave blank to skip): " sv_prov_val
if [[ -n "$sv_prov_val" ]]; then
  put_secret "SLIP_VERIFY_PROVIDER" "$sv_prov_val"
else
  echo "  [SKIP] SLIP_VERIFY_PROVIDER"
fi
unset sv_prov_val

# 13. SLIP_VERIFY_API_KEY (optional Slip Verify API Key / Bearer Token)
read -rsp "Enter SLIP_VERIFY_API_KEY (optional, leave blank to skip): " sv_key_val; echo ""
if [[ -n "$sv_key_val" ]]; then
  put_secret "SLIP_VERIFY_API_KEY" "$sv_key_val"
else
  echo "  [SKIP] SLIP_VERIFY_API_KEY"
fi
unset sv_key_val

# 14. SLIP_VERIFY_BRANCH_ID (optional, required by SlipOK endpoint URL)
read -r -p "Enter SLIP_VERIFY_BRANCH_ID (optional, SlipOK Branch ID, leave blank to skip): " sv_branch_val
if [[ -n "$sv_branch_val" ]]; then
  put_secret "SLIP_VERIFY_BRANCH_ID" "$sv_branch_val"
else
  echo "  [SKIP] SLIP_VERIFY_BRANCH_ID"
fi
unset sv_branch_val

# 15. SLIP_EXPECT_RECEIVER (optional exact Thai/EN receiver account name to enforce)
read -r -p "Enter SLIP_EXPECT_RECEIVER (optional receiver account name match, leave blank to skip): " sv_rec_val
if [[ -n "$sv_rec_val" ]]; then
  put_secret "SLIP_EXPECT_RECEIVER" "$sv_rec_val"
else
  echo "  [SKIP] SLIP_EXPECT_RECEIVER"
fi
unset sv_rec_val

# 16. ONBOARD_CALLBACK_SECRET (optional extra header shared with GitHub Action onboard_league.yml)
read -rsp "Enter ONBOARD_CALLBACK_SECRET (optional, set matching GitHub Actions secret too, leave blank to skip): " ob_sec_val; echo ""
if [[ -n "$ob_sec_val" ]]; then
  put_secret "ONBOARD_CALLBACK_SECRET" "$ob_sec_val"
else
  echo "  [SKIP] ONBOARD_CALLBACK_SECRET"
fi
unset ob_sec_val

echo ""
echo "=== Configured Production Secret Names ==="
npx wrangler secret list
