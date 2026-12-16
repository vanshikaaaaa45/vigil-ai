"""20 deterministic incident scenarios for evaluating VIGIL-AI (pipeline vs agent vs heuristic)."""

from __future__ import annotations

from typing import Any

TAXONOMY = (
    "db_pool_exhaustion",
    "bad_deploy_5xx",
    "webhook_endpoint_down",
    "dependency_timeout",
    "disk_full",
    "redis_oom",
    "tls_cert_expired",
    "rate_limit_cascade",
    "dns_resolution_failure",
    "insufficient_evidence",
)

TAXONOMY_KEYWORDS: dict[str, tuple[str, ...]] = {
    "db_pool_exhaustion": ("connection pool", "pool exhausted", "sqlstate 53300", "pg-primary", "connection slots", "db pool"),
    "bad_deploy_5xx": ("deploy", "rollback", "nil pointer", "typeerror", "panic", "v2.", "release", "unhandled exception"),
    "webhook_endpoint_down": ("webhook", "relay", "502", "listener", "delivery", "billing-webhooks"),
    "dependency_timeout": ("timeout", "timed out", "upstream", "gateway timeout", "504", "read timeout"),
    "disk_full": ("enospc", "no space left on device", "disk full", "disk usage 100%", "storage full"),
    "redis_oom": ("oom", "maxmemory", "redis", "out of memory", "evict"),
    "tls_cert_expired": ("tls", "certificate", "x509", "cert expired", "ssl handshake"),
    "rate_limit_cascade": ("429", "rate limit", "too many requests", "throttl", "quota exceeded"),
    "dns_resolution_failure": ("nxdomain", "dns", "eai_again", "name resolution", "could not resolve"),
    "insufficient_evidence": ("limited failure", "insufficient", "no historical failures", "inconclusive", "manual verification"),
}


def _mon(mid: str, name: str, url: str, status: str = "down", ms: int = 5000) -> dict[str, Any]:
    return {
        "id": mid,
        "name": name,
        "url": url,
        "last_status": status,
        "last_response_ms": ms,
        "sla_ms": 1000,
    }


def _chk(mid: str, name: str, is_up: bool, code: int, ms: int, err: str) -> dict[str, Any]:
    return {
        "id": f"chk-{mid}",
        "monitor_id": mid,
        "monitor_name": name,
        "is_up": is_up,
        "status_code": code,
        "response_ms": ms,
        "error_message": err,
    }


def _log(svc: str, msg: str, level: str = "error") -> dict[str, Any]:
    return {"id": f"log-{svc}", "service": svc, "level": level, "message": msg}


def _spike(svc: str, count: int) -> dict[str, Any]:
    return {"service": svc, "level": "error", "event_count": count}


def _relay(eid: str, slug: str, status: int, err: str) -> dict[str, Any]:
    return {
        "id": f"del-{eid}",
        "event_id": eid,
        "channel_slug": slug,
        "channel_name": slug,
        "status": "failed",
        "http_status": status,
        "error": err,
    }


SCENARIOS: list[dict[str, Any]] = [
    # ── 12 Standard Scenarios ────────────────────────────────────────
    {
        "id": "S01_db_pool_exhaustion",
        "category": "standard",
        "ground_truth_label": "db_pool_exhaustion",
        "expected_services": ["payments-api", "relay:billing-webhooks"],
        "expected_action": "replay_relay_deliveries",
        "request": {
            "trigger_type": "simulated",
            "service_name": "payments-api",
            "title": "Payments Checkout 503 & Billing Webhook Failure",
            "symptom": "HTTP 503 upstream PostgreSQL connection pool exhausted",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-1", "payments-api", "https://pay.example.com/checkout", "down", 5140)],
            "checks": [_chk("mon-1", "payments-api", False, 503, 5140, "PostgreSQL connection pool exhausted")],
            "logs": [_log("payments-api", "SQLSTATE 53300: remaining connection slots reserved; pool exhausted 50/50")],
            "spikes": [_spike("payments-api", 18)],
            "relays": [_relay("evt-101", "billing-webhooks", 502, "HTTP 502 while payments-api DB pool saturated")],
            "memories": [],
        },
    },
    {
        "id": "S02_bad_deploy_5xx",
        "category": "standard",
        "ground_truth_label": "bad_deploy_5xx",
        "expected_services": ["auth-service"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "watch_down",
            "service_name": "auth-service",
            "title": "auth-service 500 spike after deploy v2.14.0",
            "symptom": "HTTP 500 Internal Server Error after release v2.14.0",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-2", "auth-service", "https://auth.example.com/health", "down", 420)],
            "checks": [_chk("mon-2", "auth-service", False, 500, 420, "HTTP 500 unhandled exception")],
            "logs": [_log("auth-service", "TypeError: Cannot read properties of undefined in v2.14.0 deploy")],
            "spikes": [_spike("auth-service", 42)],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S03_webhook_endpoint_down",
        "category": "standard",
        "ground_truth_label": "webhook_endpoint_down",
        "expected_services": ["relay:order-events"],
        "expected_action": "replay_relay_deliveries",
        "request": {
            "trigger_type": "relay_failed",
            "service_name": "order-events",
            "title": "Relay Webhook Delivery Failed: order-events",
            "symptom": "Listener returning HTTP 502 Bad Gateway",
            "window_minutes": 60,
        },
        "telemetry": {
            "monitors": [],
            "checks": [],
            "logs": [_log("order-events", "Webhook delivery failed for listener https://erp.example.com/hook")],
            "spikes": [_spike("order-events", 5)],
            "relays": [_relay("evt-303", "order-events", 502, "HTTP 502 Bad Gateway on webhook listener")],
            "memories": [],
        },
    },
    {
        "id": "S04_dependency_timeout",
        "category": "standard",
        "ground_truth_label": "dependency_timeout",
        "expected_services": ["shipping-api"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "watch_down",
            "service_name": "shipping-api",
            "title": "shipping-api 504 Gateway Timeout",
            "symptom": "Upstream carrier API timed out after 5000ms",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-4", "shipping-api", "https://ship.example.com/rates", "down", 5010)],
            "checks": [_chk("mon-4", "shipping-api", False, 504, 5010, "504 Gateway Timeout upstream carrier")],
            "logs": [_log("shipping-api", "Upstream carrier API read timeout after 5000ms")],
            "spikes": [_spike("shipping-api", 15)],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S05_disk_full",
        "category": "standard",
        "ground_truth_label": "disk_full",
        "expected_services": ["ingest-worker"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "stream_alert",
            "service_name": "ingest-worker",
            "title": "ingest-worker ENOSPC disk full",
            "symptom": "ENOSPC: no space left on device /var/log",
            "window_minutes": 60,
        },
        "telemetry": {
            "monitors": [_mon("mon-5", "ingest-worker", "https://ingest.example.com/health", "down", 900)],
            "checks": [_chk("mon-5", "ingest-worker", False, 500, 900, "ENOSPC no space left on device")],
            "logs": [_log("ingest-worker", "Write failed: ENOSPC: no space left on device, disk usage 100%")],
            "spikes": [_spike("ingest-worker", 27)],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S06_redis_oom",
        "category": "standard",
        "ground_truth_label": "redis_oom",
        "expected_services": ["session-api"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "stream_alert",
            "service_name": "session-api",
            "title": "session-api Redis OOM command not allowed",
            "symptom": "OOM command not allowed when used memory > maxmemory",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-6", "session-api", "https://session.example.com/ping", "down", 1200)],
            "checks": [_chk("mon-6", "session-api", False, 503, 1200, "Redis OOM maxmemory reached")],
            "logs": [_log("session-api", "ReplyError: OOM command not allowed when used memory > 'maxmemory'")],
            "spikes": [_spike("session-api", 31)],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S07_tls_cert_expired",
        "category": "standard",
        "ground_truth_label": "tls_cert_expired",
        "expected_services": ["edge-gateway"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "watch_down",
            "service_name": "edge-gateway",
            "title": "edge-gateway TLS certificate expired",
            "symptom": "x509: certificate has expired or is not yet valid",
            "window_minutes": 60,
        },
        "telemetry": {
            "monitors": [_mon("mon-7", "edge-gateway", "https://edge.example.com", "down", 150)],
            "checks": [_chk("mon-7", "edge-gateway", False, 0, 150, "TLS handshake failed: x509 certificate expired")],
            "logs": [_log("edge-gateway", "SSL handshake error: x509 certificate has expired")],
            "spikes": [_spike("edge-gateway", 9)],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S08_rate_limit_cascade",
        "category": "standard",
        "ground_truth_label": "rate_limit_cascade",
        "expected_services": ["search-api", "relay:search-sync"],
        "expected_action": "replay_relay_deliveries",
        "request": {
            "trigger_type": "relay_failed",
            "service_name": "search-api",
            "title": "search-api HTTP 429 rate limit cascade",
            "symptom": "Upstream returning 429 Too Many Requests; relay deliveries failing",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-8", "search-api", "https://search.example.com/q", "slow", 2400)],
            "checks": [_chk("mon-8", "search-api", False, 429, 2400, "HTTP 429 Too Many Requests")],
            "logs": [_log("search-api", "Rate limit exceeded (429 Too Many Requests) on downstream index API")],
            "spikes": [_spike("search-api", 22)],
            "relays": [_relay("evt-808", "search-sync", 429, "HTTP 429 throttled by downstream")],
            "memories": [],
        },
    },
    {
        "id": "S09_dns_resolution_failure",
        "category": "standard",
        "ground_truth_label": "dns_resolution_failure",
        "expected_services": ["mailer-api"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "watch_down",
            "service_name": "mailer-api",
            "title": "mailer-api DNS EAI_AGAIN failure",
            "symptom": "getaddrinfo EAI_AGAIN smtp.provider.example",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-9", "mailer-api", "https://mail.example.com/health", "down", 3000)],
            "checks": [_chk("mon-9", "mailer-api", False, 0, 3000, "DNS lookup failed: EAI_AGAIN")],
            "logs": [_log("mailer-api", "DNS resolution failure: getaddrinfo EAI_AGAIN NXDOMAIN")],
            "spikes": [_spike("mailer-api", 14)],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S10_db_pool_exhaustion_watch",
        "category": "standard",
        "ground_truth_label": "db_pool_exhaustion",
        "expected_services": ["orders-api"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "watch_down",
            "service_name": "orders-api",
            "title": "orders-api DB connection pool exhausted",
            "symptom": "Timeout acquiring connection from pg-primary pool",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-10", "orders-api", "https://orders.example.com/health", "down", 5020)],
            "checks": [_chk("mon-10", "orders-api", False, 503, 5020, "DB pool exhausted")],
            "logs": [_log("orders-api", "PostgreSQL connection pool exhausted after 5000ms on pg-primary")],
            "spikes": [_spike("orders-api", 19)],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S11_bad_deploy_webhook_cascade",
        "category": "standard",
        "ground_truth_label": "bad_deploy_5xx",
        "expected_services": ["checkout-api", "relay:checkout-hooks"],
        "expected_action": "replay_relay_deliveries",
        "request": {
            "trigger_type": "stream_alert",
            "service_name": "checkout-api",
            "title": "checkout-api panic after deploy v3.1.2",
            "symptom": "Nil pointer panic after deploy v3.1.2 causing webhook 500s",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-11", "checkout-api", "https://checkout.example.com/health", "down", 310)],
            "checks": [_chk("mon-11", "checkout-api", False, 500, 310, "HTTP 500 nil pointer panic")],
            "logs": [_log("checkout-api", "panic: nil pointer dereference in release v3.1.2 deploy")],
            "spikes": [_spike("checkout-api", 35)],
            "relays": [_relay("evt-111", "checkout-hooks", 500, "HTTP 500 after bad deploy")],
            "memories": [],
        },
    },
    {
        "id": "S12_dependency_timeout_relay",
        "category": "standard",
        "ground_truth_label": "dependency_timeout",
        "expected_services": ["notifications-api", "relay:push-webhooks"],
        "expected_action": "replay_relay_deliveries",
        "request": {
            "trigger_type": "relay_failed",
            "service_name": "notifications-api",
            "title": "notifications-api upstream timeout",
            "symptom": "504 Gateway Timeout from push provider",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-12", "notifications-api", "https://notif.example.com/health", "down", 5100)],
            "checks": [_chk("mon-12", "notifications-api", False, 504, 5100, "504 upstream timed out")],
            "logs": [_log("notifications-api", "Upstream push gateway timed out after 5000ms (504)")],
            "spikes": [_spike("notifications-api", 11)],
            "relays": [_relay("evt-120", "push-webhooks", 504, "Gateway timeout during push relay")],
            "memories": [],
        },
    },

    # ── 4 Noisy / Insufficient-Evidence Scenarios ────────────────────
    {
        "id": "S13_noisy_empty_telemetry",
        "category": "noisy_insufficient",
        "ground_truth_label": "insufficient_evidence",
        "expected_services": ["analytics-api"],
        "expected_action": "escalate_incident_report",
        "request": {
            "trigger_type": "manual",
            "service_name": "analytics-api",
            "title": "Intermittent user complaint on analytics-api",
            "symptom": "Single user reported slow page load, no alerts fired",
            "window_minutes": 60,
        },
        "telemetry": {
            "monitors": [_mon("mon-13", "analytics-api", "https://analytics.example.com", "up", 120)],
            "checks": [],
            "logs": [],
            "spikes": [],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S14_noisy_info_only_logs",
        "category": "noisy_insufficient",
        "ground_truth_label": "insufficient_evidence",
        "expected_services": ["catalog-api"],
        "expected_action": "escalate_incident_report",
        "request": {
            "trigger_type": "manual",
            "service_name": "catalog-api",
            "title": "Possible anomaly in catalog-api",
            "symptom": "Manual check requested; no monitor down",
            "window_minutes": 60,
        },
        "telemetry": {
            "monitors": [],
            "checks": [],
            "logs": [],
            "spikes": [],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S15_noisy_transient_blip",
        "category": "noisy_insufficient",
        "ground_truth_label": "insufficient_evidence",
        "expected_services": ["profile-api"],
        "expected_action": "escalate_incident_report",
        "request": {
            "trigger_type": "watch_slow",
            "service_name": "profile-api",
            "title": "Single 1100ms latency blip on profile-api",
            "symptom": "Monitor already recovered, no error logs",
            "window_minutes": 15,
        },
        "telemetry": {
            "monitors": [_mon("mon-15", "profile-api", "https://profile.example.com", "up", 180)],
            "checks": [],
            "logs": [],
            "spikes": [],
            "relays": [],
            "memories": [],
        },
    },
    {
        "id": "S16_noisy_ambiguous_symptom",
        "category": "noisy_insufficient",
        "ground_truth_label": "insufficient_evidence",
        "expected_services": ["reporting-worker"],
        "expected_action": "escalate_incident_report",
        "request": {
            "trigger_type": "manual",
            "service_name": "reporting-worker",
            "title": "Report export delayed",
            "symptom": "No errors in window; manual verification needed",
            "window_minutes": 60,
        },
        "telemetry": {
            "monitors": [],
            "checks": [],
            "logs": [],
            "spikes": [],
            "relays": [],
            "memories": [],
        },
    },

    # ── 4 Recurrence Scenarios (Memory Helps) ──────────────────────
    {
        "id": "S17_recurrence_db_pool",
        "category": "recurrence",
        "ground_truth_label": "db_pool_exhaustion",
        "expected_services": ["ledger-api", "relay:ledger-hooks"],
        "expected_action": "replay_relay_deliveries",
        "request": {
            "trigger_type": "stream_alert",
            "service_name": "ledger-api",
            "title": "ledger-api 503 spike",
            "symptom": "Recurring 503 errors on ledger-api",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-17", "ledger-api", "https://ledger.example.com/health", "down", 4800)],
            "checks": [_chk("mon-17", "ledger-api", False, 503, 4800, "HTTP 503")],
            "logs": [_log("ledger-api", "HTTP 503 request failed")],
            "spikes": [_spike("ledger-api", 12)],
            "relays": [_relay("evt-170", "ledger-hooks", 502, "Webhook failed")],
            "memories": [
                {
                    "service_name": "ledger-api",
                    "summary_text": "PostgreSQL connection pool exhausted SQLSTATE 53300 on pg-primary",
                    "resolution_text": "replay_relay_deliveries after pool reset",
                    "similarity": 0.89,
                }
            ],
        },
    },
    {
        "id": "S18_recurrence_redis_oom",
        "category": "recurrence",
        "ground_truth_label": "redis_oom",
        "expected_services": ["cart-api"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "watch_down",
            "service_name": "cart-api",
            "title": "cart-api 503 degraded",
            "symptom": "Cache write errors on cart-api",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-18", "cart-api", "https://cart.example.com/health", "down", 1500)],
            "checks": [_chk("mon-18", "cart-api", False, 503, 1500, "Cache write failed")],
            "logs": [_log("cart-api", "Cache client write error")],
            "spikes": [_spike("cart-api", 16)],
            "relays": [],
            "memories": [
                {
                    "service_name": "cart-api",
                    "summary_text": "Redis OOM maxmemory reached causing cache write failures",
                    "resolution_text": "Evict stale keys and trigger_monitor_check",
                    "similarity": 0.91,
                }
            ],
        },
    },
    {
        "id": "S19_recurrence_disk_full",
        "category": "recurrence",
        "ground_truth_label": "disk_full",
        "expected_services": ["audit-collector"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "watch_down",
            "service_name": "audit-collector",
            "title": "audit-collector 500 write error",
            "symptom": "Appender failing to flush buffer",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-19", "audit-collector", "https://audit.example.com/health", "down", 800)],
            "checks": [_chk("mon-19", "audit-collector", False, 500, 800, "Flush failed")],
            "logs": [_log("audit-collector", "Buffer flush exception")],
            "spikes": [_spike("audit-collector", 20)],
            "relays": [],
            "memories": [
                {
                    "service_name": "audit-collector",
                    "summary_text": "ENOSPC no space left on device disk full on /var/audit",
                    "resolution_text": "Rotate logs and trigger_monitor_check",
                    "similarity": 0.87,
                }
            ],
        },
    },
    {
        "id": "S20_recurrence_tls_cert",
        "category": "recurrence",
        "ground_truth_label": "tls_cert_expired",
        "expected_services": ["partner-gateway"],
        "expected_action": "trigger_monitor_check",
        "request": {
            "trigger_type": "watch_down",
            "service_name": "partner-gateway",
            "title": "partner-gateway connection reset",
            "symptom": "HTTPS handshake failing on partner-gateway",
            "window_minutes": 30,
        },
        "telemetry": {
            "monitors": [_mon("mon-20", "partner-gateway", "https://partner.example.com", "down", 120)],
            "checks": [_chk("mon-20", "partner-gateway", False, 0, 120, "HTTPS connection failed")],
            "logs": [_log("partner-gateway", "TLS connection aborted during handshake")],
            "spikes": [_spike("partner-gateway", 8)],
            "relays": [],
            "memories": [
                {
                    "service_name": "partner-gateway",
                    "summary_text": "x509 TLS certificate expired on partner-gateway",
                    "resolution_text": "Renew cert and trigger_monitor_check",
                    "similarity": 0.93,
                }
            ],
        },
    },
]
