# VIGIL-AI Scenario Evaluation Summary

- **Generated:** `2026-12-16T19:02:22.574816+00:00`
- **Scenarios:** 20 (12 standard, 4 noisy/insufficient, 4 recurrence) × 3 runs each

| Mode | Status | Root-Cause Top-1 | Action Correct | Blast Precision | Blast Recall | Avg Tool Calls | Avg Latency (ms) | Avg Tokens |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `heuristic` | EXECUTED_HEURISTIC | 90.00% | 100.00% | 100.00% | 100.00% | 6 | 3.95 | 0 |
| `pipeline+scripted_llm` | EXECUTED_MOCK | 100.00% | 100.00% | 100.00% | 100.00% | 6 | 3.81 | 0 |
| `agent+scripted_llm` | EXECUTED_MOCK | 90.00% | 100.00% | 100.00% | 100.00% | 3.2 | 4.2 | 513 |
| `pipeline+groq` | NOT RUN | - | - | - | - | - | - | - |
| `agent+groq` | NOT RUN | - | - | - | - | - | - | - |

## Recurrence Memory Ablation (4 recurrence scenarios)
- **With episodic memory:** `50.00%` top-1 accuracy
- **Without episodic memory:** `25.00%` top-1 accuracy

## Live Groq Command
```bash
cd ai-service && .venv/bin/python -m eval.run_eval --live-groq
```
