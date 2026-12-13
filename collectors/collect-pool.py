"""Emit subscription evidence from the local Account Pooler."""
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

AUTH_CLAIM = "https://api.openai.com/auth"

# The only addresses that ever receive a token. Fixed HTTPS URLs, never built
# from data, so a token cannot be sent anywhere else.
ANTHROPIC_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile"
CHATGPT_RESETS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
CHATGPT_ACCOUNTS_URL = "https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27"
PROVIDER_URLS = frozenset({ANTHROPIC_PROFILE_URL, CHATGPT_RESETS_URL, CHATGPT_ACCOUNTS_URL})


class RedirectBlocked(urllib.error.HTTPError):
    """A provider answered with a redirect; the request is not repeated."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    # The stock handler follows 3xx and copies every header except the content
    # ones onto the new request, Authorization included. Refuse instead.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        fp.close()
        raise RedirectBlocked(req.full_url, code, "redirect blocked: " + msg, headers, None)


OPENER = urllib.request.build_opener(NoRedirect)


def provider_get(url, headers):
    """GET JSON from one of PROVIDER_URLS with redirects refused."""
    if url not in PROVIDER_URLS:
        raise ValueError("адрес не из списка провайдеров")
    req = urllib.request.Request(url, headers=headers)
    try:
        with OPENER.open(req, timeout=20) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        error.close()
        raise
# bb moved the pool's logins from secrets/ to files/ on 03.12.2026; read either.
POOL_DIR = Path.home() / ".bb/plugins/account-pool"


def credentials_for(account):
    name = f"account-{UUID(account['id'])}.json"
    for sub in ("files/accounts", "secrets/accounts"):
        path = POOL_DIR / sub / name
        if path.exists():
            return json.loads(path.read_text())
    raise OSError("нет входа пула для аккаунта")


def chatgpt_get(credentials, account, url):
    return provider_get(url, {
        "Authorization": "Bearer " + credentials["accessToken"],
        "ChatGPT-Account-Id": account["codexAccountId"],
        "User-Agent": "codex_cli_rs/0.0", "originator": "codex_cli_rs"})


def codex_resets(credentials, account):
    """Free limit resets OpenAI granted, with their own expiry (read-only).

    Success: {"resets": [expiry...], "resetsCheckedAt": now}; an empty list is a
    real answer ("0 left"). Failure: {"resets": None, "resetsError": ...}, so the
    panel says the data is unavailable instead of showing zero."""
    now = datetime.now(timezone.utc)
    try:
        data = chatgpt_get(credentials, account, CHATGPT_RESETS_URL)
        credits = data.get("credits")
        if credits is None:
            credits = []
        if not isinstance(credits, list):
            raise ValueError("credits is not a list")
        items = []
        for credit in credits:
            expires = datetime.fromisoformat(credit["expires_at"].replace("Z", "+00:00"))
            if credit.get("status") == "available" and credit.get("is_supported_by_plan", True) and expires > now:
                items.append(expires.isoformat())
        return {"resets": sorted(items), "resetsCheckedAt": now.isoformat()}
    except Exception as error:
        if isinstance(error, urllib.error.HTTPError):
            error.close()
        return {"resets": None, "resetsCheckedAt": None,
                "resetsError": type(error).__name__}


def codex_entitlement(credentials, account):
    """Live paid period from OpenAI; the login's id_token claim goes stale."""
    try:
        data = chatgpt_get(credentials, account, CHATGPT_ACCOUNTS_URL)
        ent = data["accounts"][account["codexAccountId"]]["entitlement"]
        if not ent.get("has_active_subscription"):
            return {"paidUntil": None, "note": "Подписка OpenAI не активна",
                    "checkedAt": datetime.now(timezone.utc).isoformat()}
        until = datetime.fromisoformat(ent["expires_at"].replace("Z", "+00:00"))
        return {"paidUntil": until.date().isoformat(),
                "checkedAt": datetime.now(timezone.utc).isoformat(),
                "note": "Срок подписки по данным OpenAI"
                        + ("" if ent.get("cancels_at") is None else ", продление отменено")}
    except Exception:
        return None


def claude_status(account):
    """Subscription status straight from Anthropic: active, past_due, canceled..."""
    try:
        token = credentials_for(account)["accessToken"]
        profile = provider_get(ANTHROPIC_PROFILE_URL, {
            "Authorization": "Bearer " + token, "anthropic-beta": "oauth-2025-04-20"})
        if profile["account"]["email"].casefold() != account["email"].casefold():
            return {}
        org = profile["organization"]
        plan = org.get("plan_display_name") or {
            "claude_pro": "Pro", "claude_max": "Max"}.get(org.get("organization_type"))
        return {"status": org.get("subscription_status"), "plan": plan}
    except Exception:
        return {}


def subscription_record(account):
    email = account["email"].casefold()
    missing = {"paidUntil": None, "checkedAt": None, "note": "Дата уточняется"}
    if account["provider"] != "codex":
        return {**missing, **claude_status(account)}
    try:
        credentials = credentials_for(account)
    except (OSError, ValueError, KeyError):
        return {**missing, "resets": None, "resetsCheckedAt": None, "resetsError": "NoLogin"}
    resets = codex_resets(credentials, account)
    live = codex_entitlement(credentials, account)
    if live is not None:
        return {**live, **resets}
    missing = {**missing, **resets}
    try:
        payload = credentials["idToken"].split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        auth = claims[AUTH_CLAIM]
        if claims["email"].casefold() != email or auth["chatgpt_account_id"] != account["codexAccountId"]:
            return missing
        until = datetime.fromisoformat(auth["chatgpt_subscription_active_until"].replace("Z", "+00:00"))
        checked = datetime.fromisoformat(auth["chatgpt_subscription_last_checked"].replace("Z", "+00:00"))
        now = datetime.now(timezone.utc)
        if not checked <= now < until:
            return {**missing, "checkedAt": checked.isoformat()}
        return {"paidUntil": until.date().isoformat(), "checkedAt": checked.isoformat(),
                "note": "Срок подписки по данным OpenAI"}
    except (OSError, ValueError, KeyError, AttributeError, IndexError, TypeError):
        return missing


def main():
    result = subprocess.run([os.getenv("BB_CLI") or "bb", "pool", "account", "list", "--json"],
                            capture_output=True, timeout=30, check=True)
    accounts = json.loads(result.stdout)["accounts"]
    output = {f"{a['provider']}:{a['email'].casefold()}": subscription_record(a)
              for a in accounts if a.get("email")}
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        sys.exit("Не удалось получить список аккаунтов пула")
