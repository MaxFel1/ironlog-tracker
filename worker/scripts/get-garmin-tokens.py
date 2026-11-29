#!/usr/bin/env python3
"""Interactive one-time Garmin OAuth1 token extractor for IRON.LOG Cloudflare Worker.

Supports standard login and Garmin 2FA/MFA. Never writes credentials to disk.
"""
import argparse
import getpass
import json
import sys


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract Garmin OAuth1 tokens via garth")
    parser.add_argument("--json", action="store_true", help="Emit token bundle as JSON on stdout (prompts go to stderr)")
    parser.add_argument("--domain", default="garmin.com", help="Garmin domain (garmin.com or garmin.cn)")
    args = parser.parse_args()

    try:
        import garth
    except ImportError:
        print("Error: Python package 'garth' is not installed.", file=sys.stderr)
        return 2

    def prompt_line(label: str) -> str:
        sys.stderr.write(label)
        sys.stderr.flush()
        return sys.stdin.readline().strip()

    email = prompt_line("Garmin Connect E-Mail: ")
    if not email:
        print("Abgebrochen: keine E-Mail eingegeben.", file=sys.stderr)
        return 1

    password = getpass.getpass("Garmin Connect Passwort: ", stream=sys.stderr)
    if not password:
        print("Abgebrochen: kein Passwort eingegeben.", file=sys.stderr)
        return 1

    garth.configure(domain=args.domain)

    def prompt_mfa() -> str:
        return prompt_line("Garmin MFA/2FA-Code: ")

    try:
        garth.login(email, password, prompt_mfa=prompt_mfa)
    except TypeError:
        # Older garth versions prompt for MFA interactively without prompt_mfa kwarg
        garth.login(email, password)

    oauth1 = garth.client.oauth1_token
    if not oauth1 or not getattr(oauth1, "oauth_token", None) or not getattr(oauth1, "oauth_token_secret", None):
        print("Fehler: Kein OAuth1-Token von Garmin erhalten.", file=sys.stderr)
        return 1

    payload = {
        "oauth1_token": oauth1.oauth_token,
        "oauth1_secret": oauth1.oauth_token_secret,
        "mfa_token": getattr(oauth1, "mfa_token", None) or "",
        "domain": getattr(oauth1, "domain", None) or args.domain,
    }

    if args.json:
        print(json.dumps(payload))
    else:
        print("\nErfolgreich eingeloggt! Diese Werte als Cloudflare Worker Secrets setzen:\n", file=sys.stderr)
        print(f"GARMIN_OAUTH1_TOKEN={payload['oauth1_token']}")
        print(f"GARMIN_OAUTH1_SECRET={payload['oauth1_secret']}")
        if payload["mfa_token"]:
            print(f"GARMIN_MFA_TOKEN={payload['mfa_token']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
