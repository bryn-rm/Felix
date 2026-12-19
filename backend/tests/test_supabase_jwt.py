"""Regression tests for the shared Supabase JWT verifier (REST, WebSocket, rate limit)."""
import json
import time

import httpx
import jwt as pyjwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import HTTPException
from jwt.algorithms import ECAlgorithm
from starlette.requests import Request

from app.api.voice import _authenticate_ws
from app.config import settings
from app.middleware import auth, supabase_jwt
from app.middleware.rate_limit import _get_user_id_from_request
from app.middleware.supabase_jwt import (
    ExpiredTokenError,
    InvalidTokenError,
    verify_access_token,
    verify_access_token_cached,
)

ISSUER = f"{settings.SUPABASE_URL}/auth/v1"
JWKS_URL = f"{ISSUER}/.well-known/jwks.json"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

class SigningKey:
    def __init__(self, kid: str):
        self.kid = kid
        self.private = ec.generate_private_key(ec.SECP256R1())

    def jwk(self) -> dict:
        jwk = json.loads(ECAlgorithm.to_jwk(self.private.public_key()))
        return {**jwk, "kid": self.kid, "alg": "ES256", "use": "sig", "key_ops": ["verify"]}

    def sign(self, **overrides) -> str:
        return pyjwt.encode(_claims(**overrides), self.private, algorithm="ES256",
                            headers={"kid": self.kid})


def _claims(**overrides) -> dict:
    claims = {
        "sub": "user-1",
        "email": "user@example.com",
        "aud": "authenticated",
        "iss": ISSUER,
        "exp": int(time.time()) + 3600,
        "user_metadata": {"full_name": "User One"},
    }
    claims.update(overrides)
    return {k: v for k, v in claims.items() if v is not None}


def _hs256(**overrides) -> str:
    return pyjwt.encode(_claims(**overrides), settings.SUPABASE_JWT_SECRET, algorithm="HS256")


class FakeJWKS:
    """Serves a mutable key list through httpx.MockTransport and counts fetches."""

    def __init__(self, *keys: SigningKey):
        self.keys = list(keys)
        self.fetches = 0
        self.fail = False

    def handler(self, request: httpx.Request) -> httpx.Response:
        assert str(request.url) == JWKS_URL
        self.fetches += 1
        if self.fail:
            return httpx.Response(503)
        return httpx.Response(200, json={"keys": [k.jwk() for k in self.keys]})


@pytest.fixture
def jwks(monkeypatch):
    fake = FakeJWKS()
    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        supabase_jwt.httpx, "AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(fake.handler), **kw),
    )
    monkeypatch.setattr(supabase_jwt, "_jwks", supabase_jwt._JWKSCache())
    monkeypatch.setattr(auth, "_jwt_cache", {})
    return fake


def _age(seconds: float) -> None:
    """Move the JWKS cache's clock back, as if ``seconds`` had passed."""
    cache = supabase_jwt._jwks
    cache._fetched_at -= seconds
    cache._attempted_at -= seconds


class FakeWebSocket:
    def __init__(self, token: str):
        self._text = json.dumps({"token": token})
        self.sent: list[dict] = []
        self.closed_code: int | None = None

    async def receive_text(self) -> str:
        return self._text

    async def send_json(self, payload: dict) -> None:
        self.sent.append(payload)

    async def close(self, code: int = 1000) -> None:
        self.closed_code = code


# ---------------------------------------------------------------------------
# Both algorithms, through REST and WebSocket
# ---------------------------------------------------------------------------

async def test_es256_token_accepted_by_rest_and_websocket(jwks):
    key = SigningKey("kid-current")
    jwks.keys = [key]
    token = key.sign()

    user = await auth.get_current_user(authorization=f"Bearer {token}")
    assert user == {"id": "user-1", "email": "user@example.com",
                    "metadata": {"full_name": "User One"}}

    ws = FakeWebSocket(token)
    assert await _authenticate_ws(ws) == {"id": "user-1", "email": "user@example.com"}
    assert ws.closed_code is None
    assert jwks.fetches == 1  # the key set is cached across both callers


async def test_hs256_token_accepted_when_secret_configured(jwks):
    claims = await verify_access_token(_hs256())
    assert claims["sub"] == "user-1"
    assert jwks.fetches == 0  # HS256 never needs the JWKS


async def test_hs256_token_rejected_when_secret_not_configured(jwks, monkeypatch):
    token = _hs256()
    monkeypatch.setattr(settings, "SUPABASE_JWT_SECRET", "")
    with pytest.raises(InvalidTokenError):
        await verify_access_token(token)

    ws = FakeWebSocket(token)
    assert await _authenticate_ws(ws) is None
    assert ws.closed_code == 4001
    assert ws.sent[-1] == {"type": "error", "message": "Unauthorized"}


# ---------------------------------------------------------------------------
# Invalid and expired tokens
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("overrides", [
    {"iss": "https://evil.supabase.co/auth/v1"},
    {"aud": "anon"},
    {"sub": None},
    {"sub": "   "},
    {"sub": 123},
    {"exp": None},
    {"iss": None},
    {"aud": None},
], ids=["wrong-iss", "wrong-aud", "no-sub", "blank-sub", "non-string-sub",
        "no-exp", "no-iss", "no-aud"])
async def test_es256_claim_validation(jwks, overrides):
    key = SigningKey("kid-current")
    jwks.keys = [key]
    with pytest.raises(InvalidTokenError):
        await verify_access_token(key.sign(**overrides))


@pytest.mark.parametrize("overrides", [
    {"iss": "https://evil.supabase.co/auth/v1"},
    {"aud": "anon"},
    {"sub": None},
    {"exp": None},
], ids=["wrong-iss", "wrong-aud", "no-sub", "no-exp"])
async def test_hs256_claim_validation(jwks, overrides):
    with pytest.raises(InvalidTokenError):
        await verify_access_token(_hs256(**overrides))


async def test_es256_bad_signature_rejected(jwks):
    real = SigningKey("kid-current")
    forger = SigningKey("kid-current")  # same kid, different private key
    jwks.keys = [real]
    with pytest.raises(InvalidTokenError):
        await verify_access_token(forger.sign())


async def test_hs256_wrong_secret_rejected(jwks):
    token = pyjwt.encode(_claims(), "some-other-secret-that-is-long-enough", algorithm="HS256")
    with pytest.raises(InvalidTokenError):
        await verify_access_token(token)


@pytest.mark.parametrize("token", ["", "not-a-jwt", "a.b.c", "eyJhbGciOiJFUzI1NiJ9.e30.sig"])
async def test_malformed_tokens_rejected(jwks, token):
    with pytest.raises(InvalidTokenError):
        await verify_access_token(token)


async def test_expired_tokens_raise_expired(jwks):
    key = SigningKey("kid-current")
    jwks.keys = [key]
    with pytest.raises(ExpiredTokenError):
        await verify_access_token(key.sign(exp=int(time.time()) - 10))
    with pytest.raises(ExpiredTokenError):
        await verify_access_token(_hs256(exp=int(time.time()) - 10))

    with pytest.raises(HTTPException) as exc:
        await auth.get_current_user(authorization=f"Bearer {key.sign(exp=int(time.time()) - 10)}")
    assert exc.value.status_code == 401
    assert exc.value.detail == "Token expired"

    ws = FakeWebSocket(key.sign(exp=int(time.time()) - 10))
    assert await _authenticate_ws(ws) is None
    assert ws.closed_code == 4001


# ---------------------------------------------------------------------------
# Algorithm confusion
# ---------------------------------------------------------------------------

async def test_alg_none_rejected(jwks):
    token = pyjwt.encode(_claims(), None, algorithm="none")
    with pytest.raises(InvalidTokenError):
        await verify_access_token(token)


@pytest.mark.parametrize("alg", ["HS384", "HS512"])
async def test_other_hmac_algorithms_rejected(jwks, alg):
    token = pyjwt.encode(_claims(), settings.SUPABASE_JWT_SECRET, algorithm=alg)
    with pytest.raises(InvalidTokenError):
        await verify_access_token(token)


async def test_rs256_rejected(jwks):
    from cryptography.hazmat.primitives.asymmetric import rsa

    rsa_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    token = pyjwt.encode(_claims(), rsa_key, algorithm="RS256", headers={"kid": "kid-current"})
    with pytest.raises(InvalidTokenError):
        await verify_access_token(token)


async def test_hs256_signed_with_public_key_rejected(jwks):
    """Classic confusion: an attacker HMAC-signs with the published public key."""
    key = SigningKey("kid-current")
    jwks.keys = [key]
    public_pem = key.private.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    import hashlib
    import hmac
    import base64

    def b64(data: bytes) -> str:
        return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

    signing_input = (
        b64(json.dumps({"alg": "HS256", "typ": "JWT", "kid": "kid-current"}).encode())
        + "." + b64(json.dumps(_claims()).encode())
    )
    sig = hmac.new(public_pem, signing_input.encode(), hashlib.sha256).digest()
    with pytest.raises(InvalidTokenError):
        await verify_access_token(f"{signing_input}.{b64(sig)}")


async def test_es256_token_without_kid_rejected(jwks):
    key = SigningKey("kid-current")
    jwks.keys = [key]
    token = pyjwt.encode(_claims(), key.private, algorithm="ES256")
    with pytest.raises(InvalidTokenError):
        await verify_access_token(token)


def test_jwks_ignores_non_es256_and_bounds_key_count():
    good = SigningKey("good").jwk()
    doc = {"keys": [
        {**good, "kid": "wrong-alg", "alg": "RS256"},
        {**good, "kid": "enc-key", "use": "enc"},
        {**good, "kid": "wrong-curve", "crv": "P-384"},
        {"kty": "oct", "kid": "hmac", "k": "c2VjcmV0", "alg": "HS256"},
        {**good, "kid": ""},
        "not-a-dict",
        good,
    ]}
    assert list(supabase_jwt._parse_jwks(doc)) == ["good"]

    many = {"keys": [SigningKey(f"k{i}").jwk() for i in range(supabase_jwt.JWKS_MAX_KEYS + 5)]}
    assert len(supabase_jwt._parse_jwks(many)) == supabase_jwt.JWKS_MAX_KEYS
    assert supabase_jwt._parse_jwks({"keys": "nope"}) == {}
    assert supabase_jwt._parse_jwks(["nope"]) == {}


# ---------------------------------------------------------------------------
# Unknown signing keys and rotation
# ---------------------------------------------------------------------------

async def test_unknown_kid_refetches_once_then_rejects(jwks):
    known = SigningKey("kid-known")
    jwks.keys = [known]
    await verify_access_token(known.sign())
    assert jwks.fetches == 1
    _age(supabase_jwt.JWKS_MIN_REFRESH_INTERVAL_S)

    stranger = SigningKey("kid-unknown")
    with pytest.raises(InvalidTokenError):
        await verify_access_token(stranger.sign())
    assert jwks.fetches == 2

    # Forged kids inside the throttle window must not trigger more fetches.
    for i in range(5):
        with pytest.raises(InvalidTokenError):
            await verify_access_token(SigningKey(f"kid-forged-{i}").sign())
    assert jwks.fetches == 2


async def test_key_rotation_picks_up_new_key_and_drops_revoked(jwks):
    old = SigningKey("kid-old")
    jwks.keys = [old]
    await verify_access_token(old.sign())
    _age(supabase_jwt.JWKS_MIN_REFRESH_INTERVAL_S)

    # Rotation: Supabase publishes the new key alongside the previous one.
    new = SigningKey("kid-new")
    jwks.keys = [new, old]
    assert (await verify_access_token(new.sign()))["sub"] == "user-1"
    assert (await verify_access_token(old.sign()))["sub"] == "user-1"
    assert jwks.fetches == 2

    # The old key is revoked; once the TTL lapses the refreshed set drops it.
    jwks.keys = [new]
    _age(supabase_jwt.JWKS_TTL_S)
    with pytest.raises(InvalidTokenError):
        await verify_access_token(old.sign())
    assert (await verify_access_token(new.sign()))["sub"] == "user-1"


async def test_ttl_refresh_failure_keeps_keys_until_max_stale(jwks):
    key = SigningKey("kid-current")
    jwks.keys = [key]
    await verify_access_token(key.sign())

    jwks.fail = True
    _age(supabase_jwt.JWKS_TTL_S)
    assert (await verify_access_token(key.sign()))["sub"] == "user-1"  # stale but bounded
    assert jwks.fetches == 2

    _age(supabase_jwt.JWKS_MAX_STALE_S)
    with pytest.raises(InvalidTokenError):
        await verify_access_token(key.sign())  # fail closed past the stale bound


async def test_jwks_unreachable_on_cold_start_rejects(jwks):
    jwks.fail = True
    with pytest.raises(InvalidTokenError):
        await verify_access_token(SigningKey("kid-current").sign())


# ---------------------------------------------------------------------------
# Sync, cache-only path (rate-limit keying) and REST cache bound
# ---------------------------------------------------------------------------

def _request(token: str) -> Request:
    return Request({
        "type": "http", "method": "GET", "path": "/", "query_string": b"",
        "headers": [(b"authorization", f"Bearer {token}".encode())],
        "client": ("203.0.113.9", 1234),
    })


async def test_cached_path_never_fetches(jwks):
    key = SigningKey("kid-current")
    jwks.keys = [key]
    token = key.sign()

    with pytest.raises(InvalidTokenError):
        verify_access_token_cached(token)
    assert _get_user_id_from_request(_request(token)) == "203.0.113.9"
    assert jwks.fetches == 0

    await verify_access_token(token)
    assert verify_access_token_cached(token)["sub"] == "user-1"
    assert _get_user_id_from_request(_request(token)) == "user-1"
    assert _get_user_id_from_request(_request(SigningKey("kid-current").sign())) == "203.0.113.9"
    assert jwks.fetches == 1


async def test_rest_cache_never_outlives_token_expiry(jwks):
    key = SigningKey("kid-current")
    jwks.keys = [key]
    token = key.sign(exp=int(time.time()) + 5)

    await auth.get_current_user(authorization=f"Bearer {token}")
    (_, cached_until), = auth._jwt_cache.values()
    assert cached_until - time.monotonic() <= 5


# ---------------------------------------------------------------------------
# Clock skew
# ---------------------------------------------------------------------------

async def test_freshly_issued_token_accepted_when_backend_clock_is_behind(jwks):
    """A token minted moments ago by a Supabase clock slightly ahead of ours
    carries an ``iat`` in our future. That is clock skew, not an invalid token:
    rejecting it 401s the API's refresh-and-retry and signs the user out."""
    key = SigningKey("kid-current")
    jwks.keys = [key]
    future_iat = int(time.time()) + 5
    assert (await verify_access_token(key.sign(iat=future_iat)))["sub"] == "user-1"
    assert (await verify_access_token(_hs256(iat=future_iat)))["sub"] == "user-1"
