"""Transactional email via Resend (verification codes)."""

import logging

import httpx

from config import settings

logger = logging.getLogger("dia.emailer")


def render_verification_code_email(code: str, expiry_minutes: int) -> str:
    """Branded, Outlook/Gmail-safe HTML for the login code email."""
    return f"""\
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#0f0f0f;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0f0f0f;padding:32px 0;">
    <tr><td align="center">
      <table role="presentation" width="440" cellpadding="0" cellspacing="0"
             style="background:#1a1a1a;border:1px solid #2a2a2a;border-radius:14px;padding:36px;">
        <tr><td style="color:#ffffff;font-size:20px;font-weight:700;padding-bottom:8px;">Dia</td></tr>
        <tr><td style="color:#9aa0a6;font-size:14px;line-height:1.5;padding-bottom:24px;">
          Use this code to sign in to Dia. It expires in {expiry_minutes} minutes.
        </td></tr>
        <tr><td align="center" style="padding-bottom:24px;">
          <div style="display:inline-block;background:#101826;border:1px solid #2b3a55;border-radius:10px;
                      color:#6c8cff;font-size:34px;font-weight:700;letter-spacing:10px;padding:16px 24px;">
            {code}
          </div>
        </td></tr>
        <tr><td style="color:#5f6368;font-size:12px;line-height:1.5;">
          If you didn't request this, you can safely ignore this email.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>"""


async def send_verification_code(email: str, code: str) -> None:
    """Email a 6-digit code via Resend. Raises on hard failure."""
    if not settings.resend_api_key:
        # Dev fallback: never silently swallow — make the code visible in logs.
        logger.warning("RESEND_API_KEY not set — code for %s is %s", email, code)
        return

    html = render_verification_code_email(code, settings.auth_code_expiry_minutes)
    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.post(
            "https://api.resend.com/emails",
            headers={"Authorization": f"Bearer {settings.resend_api_key}"},
            json={
                "from": settings.auth_from_email,
                "to": [email],
                "subject": f"Your Dia verification code is {code}",
                "html": html,
            },
        )
    if resp.status_code not in (200, 201):
        logger.error("Resend API error %d: %s", resp.status_code, resp.text)
        raise RuntimeError("Failed to send verification email")
    logger.info("Verification email sent to %s", email)
