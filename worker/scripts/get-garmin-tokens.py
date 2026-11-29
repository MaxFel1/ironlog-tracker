#!/usr/bin/env python3
"""Interactive one-time Garmin DI OAuth2 token extractor for IRON.LOG Cloudflare Worker.

Uses python-garminconnect >= 0.3.x with curl_cffi browser TLS impersonation
(replaces deprecated garth which Garmin rejects with HTTP 429).
Supports standard login and Garmin 2FA/MFA. Never writes credentials to disk.
"""
import argparse
import getpass
import json
import sys


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract Garmin DI OAuth2 tokens via garminconnect")
    parser.add_argument("--json", action="store_true", help="Emit token bundle as JSON on stdout (prompts go to stderr)")
    parser.add_argument("--domain", default="garmin.com", help="Garmin domain (garmin.com or garmin.cn)")
    args = parser.parse_args()

    try:
        from garminconnect import Garmin
        from garminconnect import client as gc_client
    except ImportError:
        print("Error: Python package 'garminconnect' (>=0.3) is not installed.", file=sys.stderr)
        return 2

    if not getattr(gc_client, "HAS_CFFI", False):
        print("Warnung: curl_cffi fehlt – Login könnte von Garmin per 429 blockiert werden.", file=sys.stderr)

    def prompt_line(label: str) -> str:
        sys.stderr.write(label)
        sys.stderr.flush()
        return sys.stdin.readline().strip()

    email = prompt_line("Garmin Connect E-Mail: ")
    if not email:
        print("Abgebrochen: keine E-Mail eingegeben.", file=sys.stderr)
        return 1

    password = getpass.getpass("Garmin Connect Passwort: ", stream=sys.stderr).rstrip("\r\n")
    if not password:
        print("Abgebrochen: kein Passwort eingegeben.", file=sys.stderr)
        return 1

    def prompt_mfa() -> str:
        return prompt_line("Garmin MFA/2FA-Code: ")

    sys.stderr.write(f"Melde {email} bei Garmin Connect an ({len(password)} Zeichen Passwort, ~5-20s)...\n")
    sys.stderr.flush()

    from garminconnect.exceptions import GarminConnectAuthenticationError

    api = Garmin(
        email,
        password,
        is_cn=(args.domain.strip().lower() == "garmin.cn"),
        prompt_mfa=prompt_mfa,
    )
    try:
        api.login()
    except GarminConnectAuthenticationError as exc:
        print(f"Anmeldung abgelehnt ({exc}). Bitte E-Mail & Passwort prüfen (z. B. ob Copy-Paste in WSL geklappt hat).", file=sys.stderr)
        return 1

    c = api.client
    payload = {
        "di_token": getattr(c, "di_token", None) or "",
        "di_refresh_token": getattr(c, "di_refresh_token", None) or "",
        "di_client_id": getattr(c, "di_client_id", None) or "",
        "domain": getattr(c, "domain", None) or args.domain,
    }

    if not payload["di_token"]:
        print(
            "Fehler: Login lieferte kein DI OAuth2 Token (ggf. nur Portal-Cookie erhalten).",
            file=sys.stderr,
        )
        return 1

    if args.json:
        print(json.dumps(payload))
    else:
        print("\nErfolgreich eingeloggt! Diese Werte als Cloudflare Worker Secrets setzen:\n", file=sys.stderr)
        print(f"GARMIN_DI_TOKEN={payload['di_token']}")
        if payload["di_refresh_token"]:
            print(f"GARMIN_DI_REFRESH_TOKEN={payload['di_refresh_token']}")
        if payload["di_client_id"]:
            print(f"GARMIN_DI_CLIENT_ID={payload['di_client_id']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
