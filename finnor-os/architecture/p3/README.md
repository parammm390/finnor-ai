# FINNOR Epistemic Runtime P3

P3 starts from workspace HEAD `8fcd8a1cebcf92791047777c0d9c70e95fc7aad2`. At the start of P3, P2 closure was still running; the latest locally certified P2 candidate was `856c0cc370adc35490b18f9dc1d7244bcf46266f`. P3 therefore began as a pure, read-only package with no production routing or execution authority changes.

P3 began as a shadow read-only observer of the authoritative planner. The [runtime package](../../packages/epistemic-runtime/) owns the types and implementation. The [P3 drivers](../../scripts/p3/) cover the frozen extension corpus, which has 24 cases and seed `31082026`.

Authoritative epistemic cutover, automatic consequential execution, stochastic probability calibration, new retrieval stores, and new authority semantics are explicitly outside P3.
