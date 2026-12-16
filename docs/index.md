---
layout: home

hero:
  name: "nogoo9"
  text: "No-CRD Pod Orchestration"
  tagline: "Agent-driven, on-demand ephemeral Kubernetes pods without custom resource operators."
  actions:
    - theme: brand
      text: Get Started
      link: /getting-started
    - theme: alt
      text: API Reference
      link: /api/
  image:
    src: /logo.png
    alt: logo

features:
  - title: "Zero CRD"
    details: "Instantly run workloads inside regular pods and namespaces without cluster-level operators or custom resources."
  - title: "Agent-Native"
    details: "Provides first-class Model Context Protocol (MCP) server endpoints optimized for AI coding agents."
  - title: "Cross-Runtime"
    details: "Runs seamlessly across Bun, Deno, and Node.js with built-in runtime detection and polyfills."
  - title: "Secure Routing Proxy"
    details: "Proxy HTTP and WebSocket traffic natively to container IPs with token/cookie isolation, header scrubbing, CORS policies, and rate limiting."
  - title: "Lifecycle & Hooks"
    details: "Automate workspace init (e.g., git cloning) and graceful termination (e.g., S3 syncing) using native pod spawner rules."
  - title: "Embedded Dashboard"
    details: "A built-in interactive React UI to view active sandboxes, templates, logs, and manage token details."
---

<p align="center" style="margin-top: 3rem; margin-bottom: 3rem;">
  <img src="/dashboard_screenshot.png" alt="no-crd Dashboard Screenshot" style="border-radius: 12px; box-shadow: 0 8px 32px rgba(0,0,0,0.35); border: 1px solid rgba(255,255,255,0.08);" width="850" />
</p>
