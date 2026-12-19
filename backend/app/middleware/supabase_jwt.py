"""
Supabase access-token verification: the one implementation behind REST
(``get_current_user``), WebSocket (``voice._authenticate_ws``) and rate-limit keying.

Accepted tokens:
  • ES256, signed by a key published in the project's JWKS
    (``{SUPABASE_URL}/auth/v1/.well-known/jwks.json``).
  • HS256 only when ``SUPABASE_JWT_SECRET`` is configured (the legacy shared
    secret). With it unset, HS256 tokens are rejected.

Every token must carry a valid signature, ``iss`` equal to ``{SUPABASE_URL}/auth/v1``,
``aud`` equal to ``authenticated``, an unexpired ``exp`` and a non-empty string
``sub``. There is no network fallback to Supabase: anything that cannot be
verified here is rejected.

Algorithm confusion: the header's ``alg`` only selects a route from a fixed
allowlist, and each route hands PyJWT exactly one algorithm with a key of the
matching type: an EC P-256 public key from the JWKS for ES256, the shared secret
for HS256. A JWKS entry is used only if it declares itself an ES256 signing key.

JWKS cache (process-local; a cache, not shared truth):
  • refreshed once older than ``JWKS_TTL_S`` (Supabase serves it with max-age=600);
  • refreshed early when a token names an unknown ``kid`` (key rotation), at most
    once per ``JWKS_MIN_REFRESH_INTERVAL_S`` so forged kids cannot hammer Supabase;
  • a refresh replaces the whole key set, so revoked keys drop out;
  • after a failed refresh the previous keys stay usable until ``JWKS_MAX_STALE_S``
    past their fetch, then nothing verifies (fail closed);
  • at most ``JWKS_MAX_KEYS`` keys are kept.
Fetches use async httpx; signature checks are CPU-only and take microseconds, so
nothing here blocks the event loop.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

import httpx
import jwt as pyjwt

from app.config import settings

logger = logging.getLogger(__name__)

AUDIENCE = "authenticated"
JWKS_TTL_S = 600.0
JWKS_MIN_REFRESH_INTERVAL_S = 30.0
JWKS_MAX_STALE_S = 3600.0
JWKS_MAX_KEYS = 10
JWKS_FETCH_TIMEOUT_S = 5.0

_REQUIRED_CLAIMS = ["exp", "sub", "iss", "aud"]


class InvalidTokenError(Exception):
    """The token is not a valid Supabase access token for this project."""


class ExpiredTokenError(InvalidTokenError):
    """The token's signature was valid but its ``exp`` has passed."""


def _auth_base_url() -> str:
    return f"{settings.SUPABASE_URL.rstrip('/')}/auth/v1"


def _parse_jwks(document: Any) -> dict[str, Any]:
    """Return ``kid -> public key`` for the ES256 signing keys in a JWKS document."""
    raw_keys = document.get("keys") if isinstance(document, dict) else None
    keys: dict[str, Any] = {}
    for jwk in raw_keys if isinstance(raw_keys, list) else []:
        if len(keys) >= JWKS_MAX_KEYS:
            break
        if not isinstance(jwk, dict):
            continue
        kid = jwk.get("kid")
        if (
            not isinstance(kid, str)
            or not kid
            or jwk.get("kty") != "EC"
            or jwk.get("crv") != "P-256"
            or jwk.get("alg") != "ES256"
            or jwk.get("use", "sig") != "sig"
        ):
            continue
        try:
            keys[kid] = pyjwt.PyJWK(jwk, algorithm="ES256").key
        except pyjwt.PyJWTError:
            continue
    return keys


class _JWKSCache:
    def __init__(self) -> None:
        self._keys: dict[str, Any] = {}
        self._fetched_at = float("-inf")    # last successful fetch
        self._attempted_at = float("-inf")  # last attempt, successful or not
        self._lock = asyncio.Lock()

    def get(self, kid: str) -> Any | None:
        """Cached key for ``kid``; never touches the network."""
        if time.monotonic() - self._fetched_at > JWKS_MAX_STALE_S:
            return None
        return self._keys.get(kid)

    def _fresh(self) -> bool:
        return time.monotonic() - self._fetched_at < JWKS_TTL_S

    async def get_or_refresh(self, kid: str) -> Any | None:
        key = self.get(kid)
        if key is not None and self._fresh():
            return key
        async with self._lock:
            # Another request may have refreshed while this one waited.
            key = self.get(kid)
            if key is not None and self._fresh():
                return key
            if time.monotonic() - self._attempted_at >= JWKS_MIN_REFRESH_INTERVAL_S:
                await self._refresh()
            return self.get(kid)

    async def _refresh(self) -> None:
        self._attempted_at = time.monotonic()
        try:
            async with httpx.AsyncClient(timeout=JWKS_FETCH_TIMEOUT_S) as client:
                response = await client.get(f"{_auth_base_url()}/.well-known/jwks.json")
                response.raise_for_status()
                keys = _parse_jwks(response.json())
        except Exception:
            logger.warning(
                "Supabase JWKS refresh failed; keeping %d cached key(s)",
                len(self._keys),
                exc_info=True,
            )
            return
        self._keys = keys
        self._fetched_at = time.monotonic()


_jwks = _JWKSCache()


def _route(token: str) -> tuple[str, str | None]:
    """Pick the verification route from the (unverified) header, or reject."""
    try:
        header = pyjwt.get_unverified_header(token)
    except pyjwt.PyJWTError as exc:
        raise InvalidTokenError("malformed token") from exc
    alg = header.get("alg")
    if alg == "ES256":
        kid = header.get("kid")
        if not isinstance(kid, str) or not kid:
            raise InvalidTokenError("missing kid")
        return alg, kid
    if alg == "HS256" and settings.SUPABASE_JWT_SECRET:
        return alg, None
    raise InvalidTokenError("unsupported signing algorithm")


def _decode(token: str, key: Any, algorithm: str) -> dict:
    try:
        claims = pyjwt.decode(
            token,
            key,
            algorithms=[algorithm],
            audience=AUDIENCE,
            issuer=_auth_base_url(),
            # iat is not checked: Supabase's clock can be a moment ahead of
            # ours, so a just-issued token's iat may lie in our future. exp
            # bounds validity; rejecting on iat would 401 fresh tokens.
            options={"require": _REQUIRED_CLAIMS, "verify_iat": False},
        )
    except pyjwt.ExpiredSignatureError as exc:
        raise ExpiredTokenError("token expired") from exc
    except pyjwt.PyJWTError as exc:
        raise InvalidTokenError(f"invalid token ({type(exc).__name__})") from exc
    sub = claims.get("sub")
    if not isinstance(sub, str) or not sub.strip():
        raise InvalidTokenError("missing subject")
    return claims


async def verify_access_token(token: str) -> dict:
    """Verify a Supabase access token and return its claims.

    Raises ``ExpiredTokenError`` or ``InvalidTokenError``; never returns an
    unverified payload.
    """
    alg, kid = _route(token)
    if alg == "HS256":
        return _decode(token, settings.SUPABASE_JWT_SECRET, "HS256")
    key = await _jwks.get_or_refresh(kid)
    if key is None:
        raise InvalidTokenError("unknown signing key")
    return _decode(token, key, "ES256")


def verify_access_token_cached(token: str) -> dict:
    """Synchronous variant that only uses already-cached keys (no network).

    For sync callers such as the rate-limit key function. A token whose key is
    not cached yet is rejected here, though ``verify_access_token`` would fetch it.
    """
    alg, kid = _route(token)
    if alg == "HS256":
        return _decode(token, settings.SUPABASE_JWT_SECRET, "HS256")
    key = _jwks.get(kid)
    if key is None:
        raise InvalidTokenError("unknown signing key")
    return _decode(token, key, "ES256")
