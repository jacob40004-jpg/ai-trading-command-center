"""Autonomy roadmap interfaces (DESIGN ONLY -- nothing here can execute a trade).

Defines the staged path from read-only analysis to (eventually) constrained autonomous
execution, the approval tokens an isolated executor would require, and the executor
port contract. There is intentionally no implementation of ``ExecutionPort`` anywhere in
this codebase; tests enforce that, and that ``CURRENT_STAGE`` is at most ``PROPOSALS``
(Stage B: AI proposals judged by the risk engine; nothing executes).
See docs/adr/0007-connector-bridge-and-execution-roadmap.md.
"""
