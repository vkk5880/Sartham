---
inclusion: always
---

# Benchmark Policy

- Benchmarks (Go `-bench`, the M4 benchmark test, any load or performance run) are never run in any environment unless written permission is given in the prompt.
- Exception: a quick benchmark (2 to 5 minutes, low resource use) may run solely to verify a bug or issue fix.
- Benchmarks that need a check but are slow: write the benchmark file only, do not run it.
- Full benchmark runs happen only on GitHub Actions through the manual `workflow_dispatch` workflow `.github/workflows/benchmarks.yml`.
- Checkpoint sign-off is not gated on benchmark results. Record benchmarks as deferred to the manual GitHub Actions run.
