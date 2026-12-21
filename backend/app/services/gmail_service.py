"""
Gmail API wrapper.

All blocking Google API calls (execute()) are run via asyncio.to_thread() so
they never block the event loop. Every method takes a Credentials object
loaded per-user via get_google_credentials(user_id) — never a singleton.
"""

import asyncio
import base64
import logging
import re
from datetime import datetime, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import parseaddr
from typing import Any

import httplib2
from google.auth.transport.requests import AuthorizedSession
from google_auth_httplib2 import AuthorizedHttp
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError

from app.services.google_api import execute_with_backoff as _execute_with_backoff

# Socket-level timeout for the underlying HTTP transport. Shorter than the
# wait_for cap in execute_with_backoff (25s) so the socket times out first
# and the worker thread exits cleanly instead of being orphaned.
_HTTP_SOCKET_TIMEOUT = 20

logger = logging.getLogger(__name__)


class GmailService:
    def __init__(self, credentials):
        self._credentials = credentials
        # build() reads the discovery doc; cache_discovery avoids the network hit
        # on subsequent instantiations within the same process.
        authed_http = AuthorizedHttp(credentials, http=httplib2.Http(timeout=_HTTP_SOCKET_TIMEOUT))
        self.service = build("gmail", "v1", http=authed_http, cache_discovery=True)

    # ------------------------------------------------------------------
    # Reading
    # ------------------------------------------------------------------

    async def get_recent_emails(
        self,
        max_results: int = 50,
        query: str = "",
        *,
        paginate: bool = False,
        max_total: int = 500,
    ) -> list[dict]:
        """
        Fetch inbox emails matching the query. Default query excludes emails
        already labelled felix-processed to avoid double-processing.

        With ``paginate=True`` the method follows ``nextPageToken`` until the
        query is exhausted or ``max_total`` messages have been collected — used
        by the sent-mail mirror so backlogs >max_results aren't truncated.
        """
        q = query or "in:inbox is:unread -label:felix-processed"

        ids: list[str] = []
        page_token: str | None = None
        while True:
            kwargs: dict[str, Any] = {
                "userId": "me",
                "maxResults": max_results,
                "q": q,
            }
            if page_token:
                kwargs["pageToken"] = page_token
            request = self.service.users().messages().list(**kwargs)
            try:
                results = await _execute_with_backoff(request, context="list inbox messages")
            except HttpError as e:
                _handle_http_error(e, context="list inbox messages")
                return []
            for msg in results.get("messages", []):
                ids.append(msg["id"])
                if len(ids) >= max_total:
                    break
            page_token = results.get("nextPageToken")
            if not paginate or not page_token or len(ids) >= max_total:
                break

        messages = []
        for msg_id in ids:
            try:
                full = await self._fetch_full_message(msg_id)
                messages.append(self._parse_message(full))
            except HttpError as e:
                logger.warning("Could not fetch message %s: %s", msg_id, e)

        return messages

    async def get_sent_emails(self, max_results: int = 200) -> list[dict]:
        """Fetch sent emails for writing style analysis."""
        request = self.service.users().messages().list(
            userId="me", maxResults=max_results, q="in:sent"
        )
        try:
            results = await _execute_with_backoff(request, context="list sent messages")
        except HttpError as e:
            _handle_http_error(e, context="list sent messages")
            return []

        messages = []
        for msg in results.get("messages", []):
            try:
                full = await self._fetch_full_message(msg["id"])
                messages.append(self._parse_message(full))
            except HttpError as e:
                logger.warning("Could not fetch sent message %s: %s", msg["id"], e)

        return messages

    async def get_message(self, message_id: str) -> dict:
        """Fetch a single message by its Gmail message ID."""
        try:
            full = await self._fetch_full_message(message_id)
        except HttpError as e:
            _handle_http_error(e, context=f"get message {message_id}")
            raise
        return self._parse_message(full)

    async def search_messages(self, query: str, max_results: int = 5) -> list[dict]:
        """Run a live Gmail search and return parsed messages.

        This is intentionally separate from the background sync path: chat can
        fall back to Gmail when Felix's local cache is incomplete or stale.
        """
        q = (query or "").strip()
        if not q:
            return []
        request = self.service.users().messages().list(
            userId="me",
            maxResults=max(1, min(int(max_results or 5), 10)),
            q=q,
        )
        try:
            results = await _execute_with_backoff(request, context="search Gmail messages")
        except HttpError as e:
            _handle_http_error(e, context="search Gmail messages")
            return []

        messages = []
        for msg in results.get("messages", []):
            try:
                # Metadata format: headers + snippet + labelIds, no body. Enough
                # to rank and display a search result; the full body is fetched
                # on demand by get_message() when the agent opens a specific email.
                meta = await self._fetch_full_message(
                    msg["id"],
                    fmt="metadata",
                    metadata_headers=["From", "To", "Cc", "Subject", "Date"],
                )
                messages.append(self._parse_message(meta))
            except HttpError as e:
                logger.warning("Could not fetch Gmail search result %s: %s", msg["id"], e)
        return messages

    async def get_thread(self, thread_id: str) -> list[dict]:
        """
        Return all messages in a thread, oldest first.
        Used to inject conversation history into draft prompts.
        """
        request = self.service.users().threads().get(
            userId="me", id=thread_id, format="full"
        )
        try:
            thread = await _execute_with_backoff(request, context=f"get thread {thread_id}")
        except HttpError as e:
            _handle_http_error(e, context=f"get thread {thread_id}")
            raise
        return [self._parse_message(m) for m in thread.get("messages", [])]

    # ------------------------------------------------------------------
    # Sending
    # ------------------------------------------------------------------

    async def send_email(
        self,
        to: str,
        subject: str,
        body: str,
        *,
        html_body: str | None = None,
        headers: dict[str, str] | None = None,
    ) -> dict:
        """Send a standalone (non-reply) email.

        If ``html_body`` is provided, the message is sent as multipart/alternative
        with both plain and HTML parts. The plain part is attached first so HTML-
        capable clients prefer the HTML rendering (RFC 2046).
        """
        if html_body:
            message: MIMEText | MIMEMultipart = MIMEMultipart("alternative")
            message.attach(MIMEText(body, "plain", "utf-8"))
            message.attach(MIMEText(html_body, "html", "utf-8"))
        else:
            message = MIMEText(body, "plain", "utf-8")
        message["to"] = to
        message["subject"] = subject
        for name, value in (headers or {}).items():
            message[name] = value
        return await self._send_raw(message)

    async def send_reply(
        self,
        to: str,
        subject: str,
        body: str,
        thread_id: str,
        original_message_id: str,  # the RFC 2822 Message-ID header value
        *,
        headers: dict[str, str] | None = None,
    ) -> dict:
        """
        Send a reply in an existing Gmail thread.

        Sets In-Reply-To and References headers so Gmail threads correctly,
        and passes threadId so the API places it in the right thread.
        """
        message = MIMEText(body, "plain", "utf-8")
        message["to"] = to
        message["subject"] = subject if subject.lower().startswith("re:") else f"Re: {subject}"
        message["In-Reply-To"] = original_message_id
        message["References"] = original_message_id
        for name, value in (headers or {}).items():
            message[name] = value
        return await self._send_raw(message, thread_id=thread_id)

    async def get_history_id(self) -> str:
        """The mailbox's current historyId (read before a send to reconcile it)."""
        request = self.service.users().getProfile(userId="me")
        try:
            profile = await _execute_with_backoff(request, context="get profile")
        except HttpError as e:
            _handle_http_error(e, context="get profile")
            raise
        return str(profile["historyId"])

    async def sent_since(self, start_history_id: str, header_names: list[str]) -> list[dict]:
        """Messages added to SENT since start_history_id, with the named headers.

        Each item is {"id": ..., "headers": {lowercased name: value}}. Raises
        when Gmail cannot answer (including an expired start_history_id, HTTP
        404), so a caller never mistakes "couldn't check" for "nothing sent".
        """
        message_ids: list[str] = []
        page_token: str | None = None
        while True:
            request = self.service.users().history().list(
                userId="me",
                startHistoryId=start_history_id,
                labelId="SENT",
                historyTypes="messageAdded",
                pageToken=page_token,
            )
            result = await _execute_with_backoff(request, context="list sent history")
            for record in result.get("history", []):
                for added in record.get("messagesAdded", []):
                    message_ids.append(added["message"]["id"])
            page_token = result.get("nextPageToken")
            if not page_token:
                break
        messages = []
        for message_id in dict.fromkeys(message_ids):
            request = self.service.users().messages().get(
                userId="me", id=message_id, format="metadata", metadataHeaders=header_names,
            )
            message = await _execute_with_backoff(request, context="get sent message headers")
            headers = {
                h.get("name", "").lower(): h.get("value", "")
                for h in message.get("payload", {}).get("headers", [])
            }
            messages.append({"id": message_id, "headers": headers})
        return messages

    # ------------------------------------------------------------------
    # Labels
    # ------------------------------------------------------------------

    async def get_or_create_label(
        self,
        name: str,
        color: dict[str, str] | None = None,
    ) -> str:
        """
        Return the label ID for `name`, creating it if it doesn't exist.
        Uses a nested path for readability: e.g. "Felix/Action Required".

        If `color` is given (a dict with `backgroundColor` and `textColor` from
        Gmail's fixed palette), it is set on creation and also patched onto a
        pre-existing label so the colour stays in sync when the mapping changes
        or when the label was first created by an older version without colour.
        """
        request = self.service.users().labels().list(userId="me")
        try:
            result = await asyncio.to_thread(request.execute)
        except HttpError as e:
            _handle_http_error(e, context=f"list labels (looking for '{name}')")
            raise

        for label in result.get("labels", []):
            if label["name"].lower() == name.lower():
                label_id = label["id"]
                if color is not None:
                    patch_request = self.service.users().labels().patch(
                        userId="me",
                        id=label_id,
                        body={"color": color},
                    )
                    try:
                        await asyncio.to_thread(patch_request.execute)
                    except HttpError as e:
                        _handle_http_error(e, context=f"patch colour on label '{name}'")
                        raise
                return label_id

        create_body: dict = {
            "name": name,
            "labelListVisibility": "labelShow",
            "messageListVisibility": "show",
        }
        if color is not None:
            create_body["color"] = color

        create_request = self.service.users().labels().create(
            userId="me",
            body=create_body,
        )
        try:
            created = await asyncio.to_thread(create_request.execute)
        except HttpError as e:
            _handle_http_error(e, context=f"create label '{name}'")
            raise
        return created["id"]

    async def apply_labels(self, message_id: str, label_ids: list[str]) -> None:
        """Add one or more labels to a message in a single API call."""
        request = self.service.users().messages().modify(
            userId="me",
            id=message_id,
            body={"addLabelIds": label_ids},
        )
        try:
            await asyncio.to_thread(request.execute)
        except HttpError as e:
            _handle_http_error(e, context=f"apply labels to message {message_id}")
            raise

    async def remove_labels(self, message_id: str, label_ids: list[str]) -> None:
        """Remove one or more labels from a message."""
        request = self.service.users().messages().modify(
            userId="me",
            id=message_id,
            body={"removeLabelIds": label_ids},
        )
        try:
            await asyncio.to_thread(request.execute)
        except HttpError as e:
            _handle_http_error(e, context=f"remove labels from message {message_id}")
            raise

    async def mark_read(self, message_id: str) -> None:
        """Remove the UNREAD label from a message."""
        await self.remove_labels(message_id, ["UNREAD"])

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    async def _fetch_full_message(
        self,
        message_id: str,
        fmt: str = "full",
        metadata_headers: list[str] | None = None,
    ) -> dict:
        """Fetch a message. `fmt="metadata"` returns headers + snippet + labelIds
        without the body — cheaper for search ranking. Pass `metadata_headers`
        to limit which headers are returned in that mode."""
        kwargs: dict = {"userId": "me", "id": message_id, "format": fmt}
        if fmt == "metadata" and metadata_headers:
            kwargs["metadataHeaders"] = metadata_headers
        request = self.service.users().messages().get(**kwargs)
        try:
            return await asyncio.to_thread(request.execute)
        except HttpError as e:
            _handle_http_error(e, context=f"fetch message {message_id}")
            raise

    async def _send_raw(self, message: MIMEText | MIMEMultipart, thread_id: str | None = None) -> dict:
        raw = base64.urlsafe_b64encode(message.as_bytes()).decode()
        body: dict = {"raw": raw}
        if thread_id:
            body["threadId"] = thread_id
        request = self.service.users().messages().send(userId="me", body=body)

        # httplib2 silently replays even a POST on RemoteDisconnected, including
        # when googleapiclient's execute(num_retries=0) is used. Keep discovery's
        # URL but use a single non-redirecting POST for this side effect.
        def send_once():
            with AuthorizedSession(self._credentials, max_refresh_attempts=0) as session:
                response = session.post(
                    request.uri, json=body, timeout=_HTTP_SOCKET_TIMEOUT, allow_redirects=False,
                )
                if not 200 <= response.status_code < 300:
                    error = HttpError(httplib2.Response({"status": response.status_code}),
                                      response.content, uri=request.uri)
                    _handle_http_error(error, context="send message")
                    raise error
                return response.json()

        return await asyncio.to_thread(send_once)

    # ------------------------------------------------------------------
    # Parsing
    # ------------------------------------------------------------------

    def _parse_message(self, raw: dict) -> dict:
        """
        Convert a Gmail API full message object into a flat dict.

        Extracts:
        - Standard headers (From, To, Subject, Date, Message-ID)
        - Plain-text body (HTML stripped as fallback)
        - received_at from internalDate (reliable; Date header can be forged/malformed)
        - from_email / from_name split from the From header
        """
        payload = raw.get("payload", {})
        headers = {h["name"].lower(): h["value"] for h in payload.get("headers", [])}

        from_raw = headers.get("from", "")
        from_name, from_email = parseaddr(from_raw)

        # internalDate is milliseconds since epoch — more reliable than the Date header
        internal_date_ms = int(raw.get("internalDate", 0))
        received_at = datetime.fromtimestamp(internal_date_ms / 1000, tz=timezone.utc)

        body = self._extract_body(payload)

        return {
            "id": raw["id"],
            "thread_id": raw.get("threadId"),
            "message_id_header": headers.get("message-id", ""),  # RFC 2822 Message-ID
            "from": from_raw,
            "from_email": from_email.lower(),
            "from_name": from_name,
            "to": headers.get("to", ""),
            "cc": headers.get("cc", ""),
            "subject": headers.get("subject", "(no subject)"),
            "received_at": received_at,
            "body": body[:50_000],  # cap to avoid storing extremely large bodies
            "snippet": raw.get("snippet", ""),
            "labels": raw.get("labelIds", []),
        }

    def _extract_body(self, payload: dict) -> str:
        """
        Recursively walk the MIME payload tree.
        Prefers text/plain; falls back to text/html (stripped of tags).
        """
        mime_type = payload.get("mimeType", "")

        # Leaf node — text/plain is exactly what we want
        if mime_type == "text/plain":
            return self._decode_part(payload)

        # Leaf node — HTML: decode and strip tags
        if mime_type == "text/html":
            html = self._decode_part(payload)
            return _strip_html(html)

        # multipart/* — recurse, prefer the plain-text part
        parts = payload.get("parts", [])
        plain = next((p for p in parts if p.get("mimeType") == "text/plain"), None)
        if plain:
            result = self._extract_body(plain)
            if result:
                return result

        # Fall back: try every part in order
        for part in parts:
            result = self._extract_body(part)
            if result:
                return result

        return ""

    def _decode_part(self, part: dict) -> str:
        data = part.get("body", {}).get("data", "")
        if not data:
            return ""
        # Gmail uses URL-safe base64 without padding; add padding to be safe
        padded = data + "=" * (4 - len(data) % 4)
        return base64.urlsafe_b64decode(padded).decode("utf-8", errors="replace")


# ---------------------------------------------------------------------------
# Utilities
# ---------------------------------------------------------------------------

def _handle_http_error(error: HttpError, context: str = "") -> None:
    """
    Log structured warnings for common Gmail API HttpError codes.

    401 — access token expired / invalid (caller should re-auth).
    403 — insufficient OAuth scope or quota exceeded.
    429 — rate limit hit (back off).

    We log and let the caller re-raise so the background job can skip
    this user gracefully without crashing the whole sync run.
    """
    code = error.resp.status if hasattr(error, "resp") else None
    prefix = f"Gmail API error [{context}]" if context else "Gmail API error"
    if code == 401:
        logger.warning("%s: 401 Unauthorized — token expired or revoked. User must re-connect.", prefix)
    elif code == 403:
        logger.warning("%s: 403 Forbidden — insufficient scope or quota. Check OAuth consent.", prefix)
    elif code == 429:
        logger.warning("%s: 429 Too Many Requests — rate limit hit. Backing off.", prefix)
    else:
        logger.warning("%s: HTTP %s — %s", prefix, code, error)


def _strip_html(html: str) -> str:
    """Very lightweight HTML stripper — removes tags and collapses whitespace."""
    # Remove <style> and <script> blocks entirely
    html = re.sub(r"<(style|script)[^>]*>.*?</\1>", "", html, flags=re.DOTALL | re.IGNORECASE)
    # Remove all remaining tags
    text = re.sub(r"<[^>]+>", " ", html)
    # Decode common HTML entities
    text = (
        text.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .replace("&#39;", "'")
    )
    # Collapse whitespace
    return re.sub(r"\s+", " ", text).strip()
