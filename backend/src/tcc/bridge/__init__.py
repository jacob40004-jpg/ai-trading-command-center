"""Data-only connector bridge.

Claude sessions that hold claude.ai connectors (Robinhood, Bigdata.com) read data with
read-only tools and push *normalized, typed snapshots* into TCC through four import
operations. The bridge is strictly inbound: it contains no operation that sends anything
to a broker or data vendor, TCC never receives connector credentials, and every payload
is treated as untrusted input. See docs/adr/0007-connector-bridge-and-execution-roadmap.md.
"""
