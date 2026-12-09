# `vigil-sdk-py` — Python & FastAPI Integration

Zero-dependency drop-in client to connect any Python or FastAPI backend to **VIGIL-AI**.

```python
from fastapi import FastAPI
from vigil_client import VigilClient

app = FastAPI()
vigil = VigilClient(api_key="vgl_live_...", service="billing-api", base_url="http://localhost:5001/api")
vigil.attach_fastapi_middleware(app)

# Manual structured logs:
vigil.info("Order checkout started", {"order_id": "ord_101"})
vigil.error("PostgreSQL pool timeout", {"active": 50})

# Relay webhook fan-out:
vigil.event("billing-webhooks", "invoice.paid", {"invoice_id": "inv_42"})
```

