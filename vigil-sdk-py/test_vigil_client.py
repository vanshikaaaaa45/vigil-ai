import json
from unittest.mock import patch

from vigil_client import VigilClient


def test_vigil_client_posts_log_with_api_key():
    captured = []

    class FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_urlopen(req, timeout=3.0):
        captured.append(
            {
                "url": req.full_url,
                "method": req.get_method(),
                "api_key": req.get_header("X-api-key"),
                "body": json.loads(req.data.decode("utf-8")),
            }
        )
        return FakeResp()

    with patch("urllib.request.urlopen", side_effect=fake_urlopen):
        client = VigilClient("vgl_py_test", service="billing", base_url="http://localhost:5001/api")
        client.log("error", "Payment failed", {"order_id": 42})
        # Wait briefly for daemon thread
        import time
        for _ in range(20):
            if captured:
                break
            time.sleep(0.02)

    assert len(captured) == 1
    assert captured[0]["url"] == "http://localhost:5001/api/logs/ingest"
    assert captured[0]["api_key"] == "vgl_py_test"
    assert captured[0]["body"]["service"] == "billing"
    assert captured[0]["body"]["level"] == "error"
