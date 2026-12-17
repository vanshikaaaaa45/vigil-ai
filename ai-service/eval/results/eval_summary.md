# VIGIL-AI Scenario Evaluation Summary

- **Generated:** `2026-12-17T08:00:20.423651+00:00`
- **Scenarios:** 20 (12 standard, 4 noisy/insufficient, 4 recurrence) × 1 runs each

| Mode | Status | Root-Cause Top-1 | Action Correct | Blast Precision | Blast Recall | Avg Tool Calls | Avg Latency (ms) | Avg Tokens |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `heuristic` | EXECUTED_HEURISTIC | 90.00% | 100.00% | 100.00% | 100.00% | 6 | 1.78 | 0 |
| `pipeline+scripted_llm` | EXECUTED_MOCK | 100.00% | 100.00% | 100.00% | 100.00% | 6 | 1.68 | 0 |
| `agent+scripted_llm` | EXECUTED_MOCK | 90.00% | 100.00% | 100.00% | 100.00% | 3.2 | 1.88 | 619.5 |
| `pipeline+groq` | EXECUTED_REAL_SERVICE | 83.33% | 66.67% | 69.45% | 75.00% | 6 | 1739.17 | 0 |
| `agent+groq` | EXECUTED_REAL_SERVICE | 100.00% | 33.33% | 100.00% | 91.67% | 1.83 | 15909.95 | 2053.3 |

## Recurrence Memory Ablation (4 recurrence scenarios)
- **With episodic memory:** `50.00%` top-1 accuracy
- **Without episodic memory:** `25.00%` top-1 accuracy

## Live Groq Command
```bash
cd ai-service && .venv/bin/python -m eval.run_eval --live-groq
```
