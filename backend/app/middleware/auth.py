"""
Auth middleware for Felix.

Two concerns live here:
1. get_current_user — validates the Supabase JWT from the Authorization header
   and returns the authenticated user. Every FastAPI route uses this as a
   Depends() — no exceptions.

2. get_google_credentials — loads this user's stored Google OAuth tokens from
   google_connections, decrypts them, auto-refreshes if expired, and returns a
   google.oauth2.credentials.Credentials object ready to use.
"""

import asyncio
import base64
import hashlib
import logging
import time
from datetime import datetime, timezone

from cryptography.fernet import Fernet
from fastapi import Depends, Header, HTTPException
from google.auth.exceptions import RefreshError
from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials

from app import db
from app.config import settings
from app.middleware.supabase_jwt import (
    ExpiredTokenError,
    InvalidTokenError,
    verify_access_token,
)

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Token encryption helpers
# ---------------------------------------------------------------------------

def _get_fernet() -> Fernet:
    """
    Build a Fernet cipher from TOKEN_ENCRYPTION_KEY.

    The env var is a 64-char hex string (from `openssl rand -hex 32`).
    Fernet needs a 32-byte URL-safe base64-encoded key, so we decode the hex
    bytes and re-encode them.
    """
    raw = bytes.fromhex(settings.TOKEN_ENCRYPTION_KEY)
    key = base64.urlsafe_b64encode(raw)
    return Fernet(key)


def encrypt_token(plaintext: str) -> str:
    return _get_fernet().encrypt(plaintext.encode()).decode()


def decrypt_token(ciphertext: str) -> str:
    return _get_fernet().decrypt(ciphertext.encode()).decode()


# ---------------------------------------------------------------------------
# JWT validation — local verification with short-lived cache
# ---------------------------------------------------------------------------

# In-memory cache: token_hash → (user_dict, expiry_timestamp)
_jwt_cache: dict[str, tuple[dict, float]] = {}
_JWT_CACHE_TTL = 60  # seconds


def _cache_cleanup() -> None:
    """Evict expired entries (called lazily on each lookup)."""
    now = time.monotonic()
    expired = [k for k, (_, exp) in _jwt_cache.items() if now > exp]
    for k in expired:
        del _jwt_cache[k]


async def get_current_user(authorization: str = Header(...)) -> dict:
    """
    Validate the Supabase JWT sent as `Authorization: Bearer <token>`.

    Verification is local (see ``app.middleware.supabase_jwt``): ES256 against
    the project's JWKS, or HS256 when SUPABASE_JWT_SECRET is configured. Results
    are cached for up to 60s, never past the token's own expiry, keyed on a hash
    of the token.

    Returns the authenticated user dict on success.
    Raises HTTP 401 on any failure.
    """
    if not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Missing auth token")
    token = authorization[7:].strip()
    if not token:
        raise HTTPException(status_code=401, detail="Missing auth token")

    # Check cache first
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    _cache_cleanup()
    cached = _jwt_cache.get(token_hash)
    if cached:
        return cached[0].copy()

    try:
        payload = await verify_access_token(token)
    except ExpiredTokenError:
        raise HTTPException(status_code=401, detail="Token expired")
    except InvalidTokenError as exc:
        logger.info("REST auth rejected: %s", exc)
        raise HTTPException(status_code=401, detail="Unauthorized")

    user = {
        "id": payload["sub"],
        "email": payload.get("email", ""),
        "metadata": payload.get("user_metadata", {}),
    }
    cache_ttl = min(_JWT_CACHE_TTL, payload["exp"] - time.time())
    if cache_ttl > 0:
        _jwt_cache[token_hash] = (user, time.monotonic() + cache_ttl)
    return user


# ---------------------------------------------------------------------------
# Google credential loading + auto-refresh
# ---------------------------------------------------------------------------

def _google_reconnect_required() -> HTTPException:
    return HTTPException(
        status_code=403,
        detail={
            "code": "google_reconnect_required",
            "message": "Google access is unavailable. Please reconnect Google in Settings.",
        },
    )


async def get_google_credentials(user_id: str) -> Credentials:
    """
    Load this user's Google OAuth tokens from google_connections, decrypt them,
    refresh if expired, persist the new token, and return Credentials.

    Raises HTTP 403 for missing/revoked grants, 503 for refresh service failures.
    """
    row = await db.query_one(
        "SELECT * FROM google_connections WHERE user_id = $1", user_id
    )
    if not row or row.get("needs_reconnect"):
        raise _google_reconnect_required()

    # Parse stored expiry (TIMESTAMPTZ comes back as datetime from asyncpg, or as an
    # ISO string from older inserts). Pass it to Credentials so .expired works correctly.
    raw_expiry = row.get("token_expiry")
    if isinstance(raw_expiry, datetime):
        expiry = raw_expiry
    elif raw_expiry:
        try:
            expiry = datetime.fromisoformat(str(raw_expiry))
        except ValueError:
            logger.warning(
                "Malformed token_expiry for user %s: %r — treating as expired", user_id, raw_expiry
            )
            expiry = None
    else:
        expiry = None

    # google-auth's _helpers.utcnow() returns a NAIVE UTC datetime (tzinfo
    # stripped for backward compat). Credentials.expired compares expiry against
    # that, so expiry must also be naive UTC — otherwise we get "can't compare
    # offset-naive and offset-aware datetimes".
    if expiry is not None and expiry.tzinfo is not None:
        expiry = expiry.astimezone(timezone.utc).replace(tzinfo=None)

    creds = Credentials(
        token=decrypt_token(row["access_token"]),
        refresh_token=decrypt_token(row["refresh_token"]),
        token_uri="https://oauth2.googleapis.com/token",
        client_id=settings.GOOGLE_CLIENT_ID,
        client_secret=settings.GOOGLE_CLIENT_SECRET,
        expiry=expiry,
    )

    if (expiry is None or creds.expired) and creds.refresh_token:
        # creds.refresh() is a synchronous blocking HTTP call — run in a thread.
        try:
            await asyncio.to_thread(creds.refresh, Request())
        except Exception as exc:
            logger.warning(
                "Google token refresh failed for user %s: %s", user_id, exc
            )
            # Only invalid_grant proves this user's grant needs new consent.
            # Transport, provider and client-configuration failures are service
            # errors, not a reason to discard the user's connection.
            revoked = isinstance(exc, RefreshError) and any(
                isinstance(arg, dict) and arg.get("error") == "invalid_grant"
                for arg in exc.args
            )
            if revoked:
                await db.execute(
                    "UPDATE google_connections SET needs_reconnect = TRUE "
                    "WHERE user_id = $1 AND access_token = $2 AND refresh_token = $3",
                    user_id, row["access_token"], row["refresh_token"],
                )
                raise _google_reconnect_required() from exc
            raise HTTPException(
                status_code=503,
                detail="Google access could not be refreshed right now. Please try again shortly.",
            ) from exc
        # Compare the loaded credentials so an older refresh cannot overwrite
        # a successful reconnect (or recreate an explicitly disconnected row).
        await db.execute(
            "UPDATE google_connections SET access_token = $4, refresh_token = $5, "
            "token_expiry = $6 WHERE user_id = $1 AND access_token = $2 AND refresh_token = $3",
            user_id, row["access_token"], row["refresh_token"],
            encrypt_token(creds.token), encrypt_token(creds.refresh_token),
            creds.expiry.replace(tzinfo=timezone.utc) if creds.expiry else None,
        )

    return creds


# ---------------------------------------------------------------------------
# Convenience dependency: current user + their Google creds in one shot
# ---------------------------------------------------------------------------

async def get_current_user_with_google(
    current_user: dict = Depends(get_current_user),
) -> tuple[dict, Credentials]:
    """
    Combined dependency for routes that need both the user and Google creds.
    Usage: user, creds = Depends(get_current_user_with_google)
    """
    creds = await get_google_credentials(current_user["id"])
    return current_user, creds
