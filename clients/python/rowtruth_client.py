"""HTTP client for the Rowtruth /v1 agent operations.

Connect:
    client = RowtruthClient("http://127.0.0.1:8787")
    # When the host turned on database-credential auth:
    client = RowtruthClient("http://127.0.0.1:8787", user="ubuntu", password="ubuntu")
"""

from __future__ import annotations

import base64
import json
import urllib.error
import urllib.request
from typing import Any


class RowtruthError(RuntimeError):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"{status}: {message}")
        self.status = status
        self.message = message


class RowtruthClient:
    def __init__(
        self,
        base_url: str,
        user: str | None = None,
        password: str | None = None,
        timeout: float = 10.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.user = user
        self.password = password
        self.timeout = timeout

    def save_fact(self, text: str, records: Any) -> Any:
        return self._post("/v1/saveFact", {"text": text, "records": records})

    def save_facts(self, facts: list[dict[str, Any]]) -> Any:
        return self._post("/v1/saveFacts", {"facts": facts})

    def lookup_facts(self, records: Any) -> Any:
        return self._post("/v1/lookupFacts", {"records": records})

    def explain_retirement(self, fact_id: str) -> Any:
        return self._post("/v1/explainRetirement", {"id": fact_id})

    def check_freshness(self, records: Any) -> Any:
        return self._post("/v1/checkFreshness", {"records": records})

    def write_record(
        self,
        table: str,
        row_id: str,
        patch: dict[str, Any],
        source: str | None = None,
    ) -> Any:
        body: dict[str, Any] = {"table": table, "rowId": row_id, "patch": patch}
        if source:
            body["source"] = source
        return self._post("/v1/writeRecord", body)

    def _post(self, path: str, body: dict[str, Any]) -> Any:
        data = json.dumps(body).encode("utf-8")
        request = urllib.request.Request(
            self.base_url + path,
            data=data,
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        if self.user is not None:
            token = base64.b64encode(
                f"{self.user}:{self.password or ''}".encode("utf-8")
            ).decode("ascii")
            request.add_header("Authorization", f"Basic {token}")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            payload = error.read().decode("utf-8")
            try:
                message = json.loads(payload).get("error", payload)
            except json.JSONDecodeError:
                message = payload
            raise RowtruthError(error.code, str(message)) from error
